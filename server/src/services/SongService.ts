import { PassThrough } from "node:stream";
import { pipeline } from 'node:stream/promises';
import { ISongService, ISongsProvider, ISongRepository } from "@/interfaces";
import fs from 'fs';
import { SongResponse } from "../types/types";
import { DownloadStatus, Provider, Song } from "@/common/types";
import { join } from "node:path";
import { InvalidIdException, ProviderNotFoundException, ServerError } from "../errors/ServerError";

export class SongService implements ISongService {
  MAX_LIMIT = 50;
  private songsCache = new Map<string, Song>();
  private readonly PATH = join(process.cwd(), 'storage', 'music');
  private activeSources = new Map<string, PassThrough>();

  constructor(private providers: ISongsProvider[], private songRepository: ISongRepository) { }

  async searchLocally(query: string): Promise<Song[]> {
    const songs = await this.songRepository.search(query);
    return songs;
  }

  async search(query: string, limit: number = 50): Promise<Song[]> {

    const clampedLimit = Math.min(Math.max(1, limit), this.MAX_LIMIT);

    const searches: Song[] = (await Promise.allSettled(this.providers.map(provider => provider.searchSongs(query, clampedLimit))))
      .filter((res): res is PromiseFulfilledResult<Song[]> => res.status === 'fulfilled')
      .map(search => search.value)
      .flat();

    const searchesResult: Song[] = (await Promise.allSettled(
      searches.map(async song => {
        const downloadStatus = await this.songRepository.getSongState(song.id) || "DownloadPending";
        song.downloadStatus = downloadStatus;
        this.songsCache.set(song.id, song);
        return song;
      })
    )).filter((res): res is PromiseFulfilledResult<Song> => res.status === 'fulfilled')
      .map(res => res.value);
    return searchesResult;
  }

  async getRelatedSongs(id: string, numberOfSongs: number = 10, source: Provider = 'Main'): Promise<Song[]> {
    const provider = this.providers.find(prov => prov.PROVIDER === source);
    if (!provider) throw new ProviderNotFoundException();

    if (!provider.isValidId(id)) throw new InvalidIdException(id, provider.PROVIDER);

    const songSearch = await provider.getRelated(id, numberOfSongs);

    const result =
      (await Promise.allSettled
        (
          songSearch.map(async song => {
            const downloadStatus: DownloadStatus = await this.songRepository.getSongState(song.id) || "DownloadPending";
            song.downloadStatus = downloadStatus;
            return song;
          })
        )
      )
        .filter((res): res is PromiseFulfilledResult<Song> => res.status === 'fulfilled')
        .map(res => {
          const song: Song = res.value;
          this.songsCache.set(song.id, song);
          return song;
        });
    return result;
  }

  async getAudioSource(id: string, source: Provider = 'Main', userId: string): Promise<SongResponse> {
    const provider = this.providers.find(provider => provider.PROVIDER === source);

    if (!provider) throw new ProviderNotFoundException();

    if (!provider.isValidId(id)) throw new InvalidIdException(id, provider.PROVIDER);

    const localPath = join(this.PATH, `${id}.${provider.FILE_EXTENSION}`);
    let song = await this.songRepository.getSongDetails(id);
    if (!song) song = await this.saveSongOnDb(id, provider, userId);
    if (!song) throw new ServerError('Unable to get song info');

    if (song.downloadStatus === "Ready" && fs.existsSync(localPath))
      return { type: 'local', localPath };

    if (this.activeSources.has(id)) {
      return { type: 'external', stream: this.activeSources.get(id)! }
    }

    const combinedStream = new PassThrough();
    this.activeSources.set(id, combinedStream);

    let fwFinishedOk = false;
    let cleanedUp = false;

    const handleCleanUpError = async (err: Error) => {
      if (cleanedUp) return;
      cleanedUp = true;

      console.error(`Download failed for ${id}: ${err.message}`);
      this.activeSources.delete(id);

      if (!combinedStream.destroyed && !combinedStream.writableEnded)
        combinedStream.destroy(err);

      try {
        await this.songRepository.setSongState(id, 'Error');
      } catch (dbError) {
        console.error(`Failed setting Error state for ${id}:`, dbError);
      }

      if (fs.existsSync(localPath)) {
        try {
          console.warn('Removing incomplete file: ', localPath);
          fs.unlinkSync(localPath);
        } catch (error) {
          console.error(error);
        }
      }
    };


    try {
      await this.songRepository.setSongState(id, "Downloading");

      const audiostream = await provider.getAudioStream(id);
      const fileWriter = fs.createWriteStream(localPath);

      // AUDIO STREAM

      audiostream.on('data', (chunk: Buffer) => {
        if (!combinedStream.destroyed && !combinedStream.writableEnded)
          combinedStream.write(chunk);
      });

      audiostream.on('end', () => {
        if (!combinedStream.destroyed && !combinedStream.writableEnded)
          combinedStream.end();
      });

      audiostream.on('close', () => {
        if (!fwFinishedOk && !cleanedUp)
          void handleCleanUpError(new Error('Stream closed before filewriter finished'));
      });

      audiostream.on('error', err => {
        console.error(`Audio stream error for ${id}`, err);
        void handleCleanUpError(err);
      });

      //------------end of audio stream--------------------------------

      //FILE WRITER
      fileWriter.on('error', err => {
        console.error(`File writer error for ${id} (${localPath})`, err);
        void handleCleanUpError(err);
      });

      fileWriter.on('finish', async () => {
        fwFinishedOk = true;
        try {
          const stats = fs.statSync(localPath);
          if (stats.size > 0) {
            await this.songRepository.setSongState(id, "Ready");
            this.activeSources.delete(id);
          } else throw new Error('File is empty');
        } catch (error) {
          if (error instanceof Error)
            void handleCleanUpError(error);
        }
      });
      //-------------------end of file writer-------------------------
      void pipeline(audiostream, fileWriter).catch(err => {
        void handleCleanUpError(err instanceof Error ? err : new Error(String(err)));
      });
    } catch (error) {
      console.error(`Error connecting to microservice for song ${id}`, error);
      await handleCleanUpError(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }

    return { type: 'external', stream: combinedStream }
  }

  private async saveSongOnDb(id: string, provider: ISongsProvider, requestedBy: string): Promise<Song | null> {
    const song = this.songsCache.get(id);
    if (song) {
      const songToSave = { ...song, requestedBy };
      await this.songRepository.save(songToSave);
      return song;
    }

    const newSong = (await provider.searchSongs(id, 1))[0];
    if (!newSong) return null;

    const downloadStatus: DownloadStatus = await this.songRepository.getSongState(id) || "DownloadPending";
    newSong.downloadStatus = downloadStatus;
    this.songsCache.set(newSong.id, newSong);

    return newSong;
  }
  async getSongsByIds(ids: string[]): Promise<Song[]> {
    return (await this.songRepository.getSongsByIds(ids));
  }
}