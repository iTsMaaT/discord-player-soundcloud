import { Soundcloud, SoundcloudTrack, SoundcloudPlaylist } from "soundcloud.ts";
import {
    BaseExtractor,
    Playlist,
    Track,
    Util,
    GuildQueueHistory,
    ExtractorSearchContext,
    ExtractorStreamable,
} from "discord-player";
import { pipeline, Readable } from "stream";

const soundcloudTrackRegex = /^(https?:\/\/(m\.|www\.)?soundcloud\.com\/([\w-]+)\/([\w-]+)(.+)?)$/;
const soundcloudShortenedTrackRegex = /^https?:\/\/on\.soundcloud\.com\/[\w-]+\/?(\?.*)?$/;
const soundcloudPlaylistRegex = /^(https?:\/\/(m\.|www\.)?soundcloud\.com\/([\w-]+)\/sets\/([\w-]+)(.+)?)$/;

const isUrl = (query: string): boolean => {
    try {
        return ["http:", "https:"].includes(new URL(query).protocol);
    } catch {
        return false;
    }
};

export interface SoundcloudExtractorInit {
    clientId?: string;
    oauthToken?: string;
    proxy?: string;
    /**
     * What `stream()` returns.
     * - `"readable"` (default): a Node Readable, same as previous versions.
     * - `"url"`: the direct stream URL (progressive MP3 if the track has one, otherwise the HLS .m3u8).
     *   discord-player hands the URL to FFmpeg, which reads both formats natively.
     */
    streamType?: "readable" | "url";
}

const filterSoundCloudPreviews = (tracks: SoundcloudTrack[],
): SoundcloudTrack[] => {
    const filtered = tracks.filter(t => t.policy?.toUpperCase() === "ALLOW" || !(t.duration === 30000 && t.full_duration > 30000));
    return filtered.length > 0 ? filtered : tracks;
};

/** Tracks only offered as DRM-encrypted HLS can't be played by anything */
const isPlayable = (track: SoundcloudTrack): boolean => {
    const transcodings = track.media?.transcodings;
    if (!transcodings?.length) return true;
    return transcodings.some((t) => !t.format?.protocol?.includes("encrypted"));
};

export class SoundcloudExtractor extends BaseExtractor<SoundcloudExtractorInit> {
    static identifier = "com.discord-player.soundcloudextractor";
    static instance: SoundcloudExtractor | null = null;

    public internal = new Soundcloud(this.options.clientId, this.options.oauthToken);

    async activate() {
        this.protocols = ["scsearch", "soundcloud"];
        SoundcloudExtractor.instance = this;
    }

    async deactivate() {
        this.protocols = [];
        SoundcloudExtractor.instance = null;
    }

    async validate(query: string): Promise<boolean> {
        return !isUrl(query) ||
            [soundcloudTrackRegex, soundcloudShortenedTrackRegex, soundcloudPlaylistRegex].some(regex => regex.test(query));
    }

    async getRelatedTracks(track: Track, history: GuildQueueHistory) {
        // soundcloud.ts types `related()` as `{ collection }`, but at runtime it returns the collection array itself.
        const response: unknown = await this.internal.tracks.related(track.url, 5).catch(() => []);
        const data = (Array.isArray(response)
            ? response
            : (response as { collection?: SoundcloudTrack[] } | null)?.collection ?? []) as SoundcloudTrack[];
        if (!data.length) return this.createResponse();

        const unique = filterSoundCloudPreviews(data).filter(t => !history.tracks.some(h => h.url === t.permalink_url));
        return this.createResponse(null, (unique.length ? unique : data).map(t => this.buildTrack(t, { requestedBy: track.requestedBy! }))); // Use buildTrack here and pass the requestedBy from the track object
    }

    buildPlaylist(data: SoundcloudPlaylist, context: ExtractorSearchContext): Playlist {
        const playlist = new Playlist(this.context.player, {
            title: data.title,
            description: data.description ?? "",
            thumbnail: data.artwork_url ?? (data.tracks && data.tracks[0]?.artwork_url),
            type: "playlist",
            source: "soundcloud",
            author: { name: data.user.username, url: data.user.permalink_url },
            tracks: [],
            id: data.id.toString(),
            url: data.permalink_url,
            rawPlaylist: data,
        });
    
        playlist.tracks = data.tracks.map(song => this.buildTrack(song, context, playlist));
    
        return playlist;
    }

    buildTrack(trackInfo: SoundcloudTrack, context: ExtractorSearchContext, playlist?: Playlist): Track {
        return new Track(this.context.player, {
            title: trackInfo.title,
            url: trackInfo.permalink_url,
            duration: Util.buildTimeCode(Util.parseMS(trackInfo.duration)),
            description: trackInfo.description ?? "",
            thumbnail: trackInfo.artwork_url,
            views: trackInfo.playback_count,
            author: trackInfo.user.username,
            requestedBy: context.requestedBy,
            source: "soundcloud",
            engine: trackInfo,
            metadata: trackInfo,
            requestMetadata: async () => trackInfo,
            cleanTitle: trackInfo.title,
            playlist: playlist,
        });
    }

    // on.soundcloud.com links 404 on the API, so follow the redirect to the canonical URL first
    private async resolveShortUrl(query: string): Promise<string> {
        const res = await fetch(query, { redirect: "manual" }).catch(() => null);
        const location = res?.headers.get("location");
        if (!location) return query;
        const url = new URL(location, query);
        url.search = "";
        return url.href;
    }

    async handle(query: string, context: ExtractorSearchContext) {
        if (soundcloudShortenedTrackRegex.test(query)) query = await this.resolveShortUrl(query);

        if (soundcloudPlaylistRegex.test(query)) {
            const data = await this.internal.playlists.get(query).catch(() => null);
            if (!data) return this.createResponse();

            const playlist = this.buildPlaylist(data, context);

            return this.createResponse(playlist, playlist.tracks);
        }

        if (soundcloudTrackRegex.test(query)) {
            const trackInfo = await this.internal.tracks.get(query).catch(() => null);
            return trackInfo ? { playlist: null, tracks: [this.buildTrack(trackInfo, context)] } : this.createResponse();
        }

        // Default case - search
        let tracks = await this.internal.tracks.search({ q: query }).then(t => t.collection).catch(() => []);
        if (!tracks.length) tracks = await this.internal.tracks.searchAlt(query).catch(() => []);
        if (!tracks.length) return this.createResponse();

        return {
            playlist: null,
            tracks: filterSoundCloudPreviews(tracks).filter(t => t.streamable && isPlayable(t)).map(t => this.buildTrack(t, context)),
        };
    }

    public async bridge(
        track: Track,
        sourceExtractor: BaseExtractor | null,
    ): Promise<ExtractorStreamable | null> {
        if (sourceExtractor?.identifier === this.identifier) 
            return this.stream(track);
        
    
        const query =
          sourceExtractor?.createBridgeQuery(track) ??
          `${track.author} - ${track.title}`;
    
        const info = await this.handle(query, {
            requestedBy: track.requestedBy,
        });
    
        for (const candidate of info.tracks.slice(0, 3)) {
            const result = await this.stream(candidate).catch((error) => {
                this.debug(`Couldn't bridge "${track.title}" to ${candidate.url}: ${error.message}`);
                return null;
            });
            if (!result) continue;
            track.bridgedTrack = candidate;
            track.bridgedExtractor = this;
            return result;
        }

        return null;
    }

    async stream(info: Track): Promise<ExtractorStreamable> {
        if (!(info instanceof Track)) throw new Error("Invalid track object");

        if (this.options.streamType === "url") {
            const url =
                (await this.internal.util.streamLink(info.url, "progressive").catch(() => null)) ??
                (await this.internal.util.streamLink(info.url, "hls").catch(() => null));
            if (!url) throw new Error("Could not extract stream URL from this track source");
            return url;
        }

        const stream = await this.internal.util.streamTrack(info.url).catch(() => null);
        if (!stream) throw new Error("Could not extract stream from this track source");
        return stream as Readable;
    }
}