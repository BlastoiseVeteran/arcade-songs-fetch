import axios from 'axios';
import log4js from 'log4js';
import { ensureNoDuplicateEntry } from '@/_core/utils';
import {
  IntlSheet, JpSheet, Sheet, SheetInternalLevel, Song, SongOrder,
} from '@@/db/chunithm/models';

const logger = log4js.getLogger('chunithm/import-zetaraku');
logger.level = log4js.levels.INFO;

/*
  Dataset published by https://arcade-songs.zetaraku.dev/chunithm/ (the same
  file the web UI loads).

  SEGA's public music.json only lists songs that are still on the official
  site, so the generated database is missing collab/delisted tracks that only
  exist upstream (for example "]-[|/34<#!"). This importer reconciles the
  published dataset into the DB, so the generated data.json ends up with the
  complete list instead of a SEGA-only subset.
*/
const DATA_URL = 'https://dp4p6x0xfi5o9.cloudfront.net/chunithm/data.json';
const IMAGE_BASE_URL = 'https://dp4p6x0xfi5o9.cloudfront.net/chunithm/img/cover/';

function extractSong(rawSong: Record<string, any>) {
  return {
    songId: rawSong.songId,

    category: rawSong.category,
    title: rawSong.title,
    artist: rawSong.artist,

    imageName: rawSong.imageName,
    imageUrl: rawSong.imageName
      ? new URL(rawSong.imageName, IMAGE_BASE_URL).toString()
      : null,

    version: rawSong.version,
    releaseDate: rawSong.releaseDate,

    isNew: rawSong.isNew,
    isLocked: rawSong.isLocked,

    comment: rawSong.comment,
  };
}

function extractSheets(rawSong: Record<string, any>) {
  return (rawSong.sheets ?? []).map((sheet: Record<string, any>) => ({
    songId: rawSong.songId,
    type: sheet.type,
    difficulty: sheet.difficulty,
    level: sheet.level,
  }));
}

function extractInternalLevels(rawSong: Record<string, any>) {
  return (rawSong.sheets ?? [])
    .filter((sheet: Record<string, any>) => sheet.internalLevel != null)
    .map((sheet: Record<string, any>) => ({
      songId: rawSong.songId,
      type: sheet.type,
      difficulty: sheet.difficulty,
      internalLevel: sheet.internalLevel,
    }));
}

function extractRegionSheets(rawSong: Record<string, any>) {
  const jp: Record<string, any>[] = [];
  const intl: Record<string, any>[] = [];

  for (const sheet of rawSong.sheets ?? []) {
    const key = {
      songId: rawSong.songId,
      type: sheet.type,
      difficulty: sheet.difficulty,
    };

    if (sheet.regions?.jp) jp.push(key);
    if (sheet.regions?.intl) intl.push(key);
  }

  return { jp, intl };
}

export default async function run() {
  logger.info(`Fetching data from: ${DATA_URL} ...`);
  const response = await axios.get(DATA_URL);

  const rawSongs: Record<string, any>[] = response.data.songs;
  logger.info(`OK, ${rawSongs.length} songs fetched.`);

  logger.info('Ensuring every song has an unique songId ...');
  ensureNoDuplicateEntry(rawSongs.map((rawSong) => rawSong.songId));

  const existingSongIds = new Set(
    (await Song.findAll<any>({ attributes: ['songId'] })).map((song) => song.songId),
  );
  const newSongs = rawSongs.filter((rawSong) => !existingSongIds.has(rawSong.songId));
  logger.info(`${newSongs.length} song(s) are not in SEGA's list, inserting them ...`);

  if (newSongs.length > 0) {
    const maxSortOrder = ((await SongOrder.max('sortOrder')) as number | null) ?? 0;

    await Song.bulkCreate(newSongs.map(extractSong));
    await SongOrder.bulkCreate(newSongs.map((rawSong, index) => ({
      songId: rawSong.songId,
      sortOrder: maxSortOrder + index + 1,
    })));

    const newSongIds = new Set(newSongs.map((rawSong) => rawSong.songId));
    const newRaws = rawSongs.filter((rawSong) => newSongIds.has(rawSong.songId));

    await Promise.all(newRaws
      .flatMap(extractInternalLevels)
      .map((sheet) => SheetInternalLevel.upsert(sheet)));

    await Promise.all(newRaws
      .flatMap((rawSong) => extractRegionSheets(rawSong).jp)
      .map((sheet) => JpSheet.upsert(sheet)));

    await Promise.all(newRaws
      .flatMap((rawSong) => extractRegionSheets(rawSong).intl)
      .map((sheet) => IntlSheet.upsert(sheet)));
  }

  logger.info('Updating sheets ...');
  const sheets = rawSongs.flatMap(extractSheets);
  await Promise.all(sheets.map((sheet) => Sheet.upsert(sheet)));

  logger.info('Done!');
}

if (require.main === module) run();
