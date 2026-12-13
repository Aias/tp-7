import fs from 'node:fs';
import path from 'node:path';
import { CryptoHasher, S3Client } from 'bun';
import type { Config } from './config.js';
import { acquireLock } from './ingest.js';

export interface ArchiveResult {
	archived: string[];
	failed: string[];
}

/**
 * Moves the audio in every transcribed recording's folder to the bucket, keyed
 * by its path relative to recordingsDir, and replaces each file with a
 * `<name>.r2` holding its object's URI. Ingest and meeting recovery find a
 * recording's folder by a file name that starts with its stem, which the
 * `.r2` file keeps. A file that fails to upload stays for the next run.
 */
export async function archive(config: Config): Promise<ArchiveResult> {
	const result: ArchiveResult = { archived: [], failed: [] };
	const releaseLock = acquireLock(config.recordingsDir, 'archive');
	if (!releaseLock) {
		console.log('Archiving is already running.');
		return result;
	}
	try {
		const bucket = new S3Client({
			endpoint: process.env.S3_ENDPOINT,
			bucket: process.env.S3_BUCKET,
			accessKeyId: process.env.S3_ACCESS_KEY_ID,
			secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
		});
		const attempted = new Set<string>();
		for (;;) {
			const key = findTranscribedAudio(config).find((file) => !attempted.has(file));
			if (!key) {
				return result;
			}
			attempted.add(key);
			try {
				console.log(`☁️  Archiving ${key}...`);
				await archiveFile(bucket, path.join(config.recordingsDir, key), key);
				result.archived.push(key);
			} catch (error) {
				console.error(
					`❌ Archiving ${key} failed:`,
					error instanceof Error ? error.message : error,
				);
				result.failed.push(key);
			}
		}
	} finally {
		releaseLock();
	}
}

/** Skips folders without a finished transcript, which a pipeline run is still filling or will retry. */
function findTranscribedAudio({ recordingsDir, deviceFolders }: Config): string[] {
	return Object.values(deviceFolders)
		.flatMap((area) => fs.globSync(`${area}/*/*-transcript.md`, { cwd: recordingsDir }))
		.map((transcript) => path.dirname(transcript))
		.flatMap((folder) =>
			fs
				.readdirSync(path.join(recordingsDir, folder))
				.filter((name) => /^(audio|video)\//.test(Bun.file(name).type))
				.map((name) => path.join(folder, name)),
		);
}

/** Reads the upload back before deleting the local file, since the bucket then holds the only copy. */
async function archiveFile(bucket: S3Client, file: string, key: string): Promise<void> {
	const local = Bun.file(file);
	const stored = bucket.file(key);
	await stored.write(local);
	if ((await sha256(stored)) !== (await sha256(local))) {
		throw new Error('the uploaded copy differs from the local file');
	}
	fs.writeFileSync(`${file}.r2`, `s3://${process.env.S3_BUCKET}/${key}\n`);
	fs.rmSync(file);
}

async function sha256(file: Blob): Promise<string> {
	const hasher = new CryptoHasher('sha256');
	for await (const chunk of file.stream()) {
		hasher.update(chunk);
	}
	return hasher.digest('hex');
}
