import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';
import type { Log } from '../core/logging';

/**
 * Google's Antigravity CLI (`agy`), which the agent runs as `agy acp`. Each extension release pins
 * one version, so an extension update brings its CLI with it. To move to a newer CLI, read
 * `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`
 * for each platform below (`windows_amd64`, `darwin_arm64`, `linux_amd64`, ...) and copy its
 * `version`, `url` and `sha512` here.
 */
export const AGY_VERSION = '1.5.25';

const RELEASE_ROOT = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-4542227695927296`;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const EXTRACT_TIMEOUT_MS = 5 * 60_000;
const MAX_REDIRECTS = 5;
// Google's edge sometimes hands out a connection that delivers a few KB a minute; it never goes idle, so
// only its speed gives it away.
const MIN_BYTES_PER_SECOND = 32_000;
const STALL_WINDOW_MS = 20_000;
const DOWNLOAD_ATTEMPTS = 3;
const MARKER_FILE = 'installed-version';

export interface AgyRelease {
	url: string;
	sha512: string;
	/** The program's name once installed. */
	command: string;
	/** The program inside a `.tar.gz` download; absent when the download is the program itself. */
	archiveEntry?: string;
}

/** The pinned release for a platform, or `undefined` where Google publishes none. */
export function agyReleaseFor(platform: NodeJS.Platform = process.platform, arch: string = process.arch): AgyRelease | undefined {
	switch (`${platform}-${arch}`) {
		case 'win32-x64':
			return { url: `${RELEASE_ROOT}/windows-x64/cli_windows_x64.exe`, command: 'agy.exe', sha512: 'e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5' };
		case 'win32-arm64':
			return { url: `${RELEASE_ROOT}/windows-arm/cli_windows_arm64.exe`, command: 'agy.exe', sha512: 'c8483184c71401b8dd8aff99e4fa5cefe0b927cc0cae5e872a023ca2628ed6e6d886f1884a307dab6e824c4cd4dbe01a36176135d72aebed717d48da15f1d401' };
		case 'darwin-x64':
			return { url: `${RELEASE_ROOT}/darwin-x64/cli_mac_x64.tar.gz`, command: 'agy', archiveEntry: 'antigravity', sha512: '243220c0275aa4349300cbbe9e59da3ed0eb60c753d0acaada777aa5bfe5862a03cc883df19e2cd126ed3e537d10faf1d38681ec61cb0e4edf278fb6300ccac5' };
		case 'darwin-arm64':
			return { url: `${RELEASE_ROOT}/darwin-arm/cli_mac_arm64.tar.gz`, command: 'agy', archiveEntry: 'antigravity', sha512: 'e007426b67a3fbff14bd954c1061cb839b3229562731a5a4968448bddcf4a68c0d6d55e5ed6de0bbf049673e31a4fd3b50522848b6e0c142996ed79352c2e40a' };
		case 'linux-x64':
			return { url: `${RELEASE_ROOT}/linux-x64/cli_linux_x64.tar.gz`, command: 'agy', archiveEntry: 'antigravity', sha512: 'b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a' };
		case 'linux-arm64':
			return { url: `${RELEASE_ROOT}/linux-arm/cli_linux_arm64.tar.gz`, command: 'agy', archiveEntry: 'antigravity', sha512: 'dc0b974affde9623b159eec34d72fd48f0d220538a7fa60c68ff78615e65b732a3e02069f0c46c3c7d25493a19f9a6da6fe60dd71d35dc3eb1dc5718b747d446' };
		default:
			return undefined;
	}
}

export type DownloadProgress = (received: number, total: number | undefined) => void;
export type FetchTo = (url: string, destination: string, onProgress?: DownloadProgress) => Promise<void>;

/**
 * Keeps the Antigravity CLI in the agent's storage folder, one folder per version (`v1.5.3`).
 * Nothing is downloaded unless `install` is called.
 */
export class AgyInstaller {

	constructor(
		private readonly root: string,
		private readonly log: Log,
		private readonly release: AgyRelease | null = agyReleaseFor() ?? null,
		private readonly fetchTo: FetchTo = download,
	) { }

	private get versionDirectory(): string {
		return path.join(this.root, `v${AGY_VERSION}`);
	}

	/** The program when the pinned version is fully installed. */
	async find(): Promise<string | undefined> {
		return this.release ? this.completeInstall(this.versionDirectory, AGY_VERSION) : undefined;
	}

	/** The newest fully installed earlier version of the CLI; it stays in use until the pinned one is installed. */
	async findPrevious(): Promise<string | undefined> {
		for (const name of await this.olderVersionFolders()) {
			const file = await this.completeInstall(path.join(this.root, name), name.slice(1));
			if (file) {
				return file;
			}
		}
		return undefined;
	}

	/** Whether something older is installed (an earlier CLI, or the ACP server earlier releases ran), so the pinned version is worth fetching unasked. */
	async hasOlderInstall(): Promise<boolean> {
		return (await this.olderVersionFolders()).length > 0;
	}

	/** Downloads, checks and installs the pinned version unless it is already there, then removes older installs. */
	async install(onProgress?: DownloadProgress): Promise<string> {
		const existing = await this.find();
		if (existing) {
			return existing;
		}
		const release = this.release;
		if (!release) {
			throw new Error(`Google publishes no Antigravity CLI for ${process.platform}-${process.arch}.`);
		}

		await fs.promises.mkdir(this.root, { recursive: true });
		// A folder of its own per attempt, so two windows installing at once never share files.
		const work = await fs.promises.mkdtemp(path.join(this.root, `install-${process.pid}-`));
		try {
			const downloaded = path.join(work, 'download');
			this.log(`Downloading the Antigravity CLI ${AGY_VERSION} from ${release.url}`);
			await this.fetchTo(release.url, downloaded, onProgress);
			if (await sha512Of(downloaded) !== release.sha512) {
				throw new Error('The downloaded Antigravity CLI failed its checksum check, so it was not installed.');
			}

			const unpacked = path.join(work, 'unpacked');
			await fs.promises.mkdir(unpacked);
			const program = path.join(unpacked, release.command);
			if (release.archiveEntry) {
				await extractTarGz(downloaded, unpacked, release.archiveEntry);
				await fs.promises.rename(path.join(unpacked, release.archiveEntry), program);
			} else {
				await fs.promises.rename(downloaded, program);
			}
			if (process.platform !== 'win32') {
				await fs.promises.chmod(program, 0o755);
			}
			// Written last: its presence is what marks the install as complete.
			await fs.promises.writeFile(path.join(unpacked, MARKER_FILE), AGY_VERSION, 'utf8');

			if (!await this.find()) {
				await fs.promises.rm(this.versionDirectory, { recursive: true, force: true });
				await fs.promises.rename(unpacked, this.versionDirectory);
			}
			this.log(`Installed the Antigravity CLI ${AGY_VERSION} in ${this.versionDirectory}`);
		} finally {
			await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
		}

		await this.removeOlderInstalls();
		const installed = await this.find();
		if (!installed) {
			throw new Error('The Antigravity CLI was installed but could not be found afterwards.');
		}
		return installed;
	}

	private async completeInstall(directory: string, version: string): Promise<string | undefined> {
		try {
			const marker = await fs.promises.readFile(path.join(directory, MARKER_FILE), 'utf8');
			const file = path.join(directory, this.release!.command);
			await fs.promises.access(file);
			return marker.trim() === version ? file : undefined;
		} catch {
			return undefined;
		}
	}

	/** `v<version>` folders other than the pinned one, newest first. */
	private async olderVersionFolders(): Promise<string[]> {
		if (!this.release) {
			return [];
		}
		let names: string[];
		try {
			names = await fs.promises.readdir(this.root);
		} catch {
			return [];
		}
		const current = path.basename(this.versionDirectory);
		return names.filter(name => /^v\d+(\.\d+)*$/.test(name) && name !== current).sort(compareVersionsNewestFirst);
	}

	/** Best effort: a window still running an older version may hold its files open. */
	private async removeOlderInstalls(): Promise<void> {
		for (const name of await this.olderVersionFolders()) {
			await fs.promises.rm(path.join(this.root, name), { recursive: true, force: true }).catch(error => {
				this.log(`Could not remove the old files "${name}": ${error instanceof Error ? error.message : String(error)}`, 'warn');
			});
		}
	}
}

/** Orders folder names such as `v1.5.10` and `v1.5.3` by their numbers, newest first. */
function compareVersionsNewestFirst(a: string, b: string): number {
	const parts = (name: string) => name.slice(1).split('.').map(Number);
	const left = parts(a);
	const right = parts(b);
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const difference = (right[index] ?? 0) - (left[index] ?? 0);
		if (difference !== 0) {
			return difference;
		}
	}
	return 0;
}

function sha512Of(file: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const hash = crypto.createHash('sha512');
		fs.createReadStream(file)
			.on('data', chunk => hash.update(chunk))
			.on('error', reject)
			.on('end', () => resolve(hash.digest('hex')));
	});
}

export interface DownloadOptions {
	/** A connection that delivers less than this for a whole window is given up on. */
	minBytesPerSecond?: number;
	windowMs?: number;
	/** How many connections to try when they stall. */
	attempts?: number;
	get?: typeof https.get;
}

class StalledDownloadError extends Error { }

/**
 * Downloads over HTTPS only, following a few redirects, and checks the size when the server states it.
 * A connection that only trickles (the idle timeout never fires on it) is dropped and the file is
 * fetched again over a fresh one.
 */
export async function download(url: string, destination: string, onProgress?: DownloadProgress, options: DownloadOptions = {}): Promise<void> {
	const attempts = options.attempts ?? DOWNLOAD_ATTEMPTS;
	for (let attempt = 1; ; attempt++) {
		try {
			return await downloadOnce(url, destination, onProgress, options);
		} catch (error) {
			if (!(error instanceof StalledDownloadError)) {
				throw error;
			}
			if (attempt >= attempts) {
				throw new Error(`Downloading the Antigravity CLI is too slow: the connection delivered less than ${Math.round((options.minBytesPerSecond ?? MIN_BYTES_PER_SECOND) / 1000)} KB/s, ${attempts} times in a row. Check the network and try again.`, { cause: error });
			}
		}
	}
}

function downloadOnce(url: string, destination: string, onProgress: DownloadProgress | undefined, options: DownloadOptions, redirects = 0): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (!url.startsWith('https://')) {
			reject(new Error(`Refusing to download from a non-HTTPS address: ${url}`));
			return;
		}
		const minBytesPerSecond = options.minBytesPerSecond ?? MIN_BYTES_PER_SECOND;
		const windowMs = options.windowMs ?? STALL_WINDOW_MS;
		let received = 0;
		let file: fs.WriteStream | undefined;
		const fail = (error: Error) => {
			clearInterval(watchdog);
			file?.destroy();
			reject(error);
		};
		const request = (options.get ?? https.get)(url, { timeout: DOWNLOAD_TIMEOUT_MS }, response => {
			const status = response.statusCode ?? 0;
			if (status >= 300 && status < 400 && response.headers.location) {
				response.resume();
				clearInterval(watchdog);
				if (redirects >= MAX_REDIRECTS) {
					reject(new Error('Too many redirects while downloading the Antigravity CLI.'));
					return;
				}
				downloadOnce(new URL(response.headers.location, url).toString(), destination, onProgress, options, redirects + 1).then(resolve, reject);
				return;
			}
			if (status !== 200) {
				response.resume();
				fail(new Error(`Downloading the Antigravity CLI failed with HTTP ${status}.`));
				return;
			}

			const total = Number(response.headers['content-length']) || undefined;
			const output = file = fs.createWriteStream(destination);
			response.on('data', (chunk: Buffer) => {
				received += chunk.length;
				onProgress?.(received, total);
			});
			response.on('error', fail);
			output.on('error', fail);
			output.on('finish', () => {
				clearInterval(watchdog);
				if (total !== undefined && received !== total) {
					reject(new Error(`The download stopped early (${received} of ${total} bytes).`));
				} else {
					resolve();
				}
			});
			response.pipe(output);
		});
		let checked = 0;
		const watchdog = setInterval(() => {
			if (received - checked < minBytesPerSecond * windowMs / 1000) {
				request.destroy(new StalledDownloadError('The download stalled.'));
			}
			checked = received;
		}, windowMs);
		request.on('timeout', () => request.destroy(new Error('The download timed out.')));
		request.on('error', fail);
	});
}

/** Takes one file out of a `.tar.gz` with the system `tar`, which every supported platform has. */
function extractTarGz(archive: string, destination: string, entry: string): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		cp.execFile('tar', ['-xzf', archive, '-C', destination, entry], { timeout: EXTRACT_TIMEOUT_MS, windowsHide: true }, error => {
			if (!error) {
				resolve();
			} else if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				reject(new Error('Could not unpack the Antigravity CLI because "tar" is not installed.'));
			} else {
				reject(new Error(`Could not unpack the Antigravity CLI: ${error.message}`));
			}
		});
	});
}
