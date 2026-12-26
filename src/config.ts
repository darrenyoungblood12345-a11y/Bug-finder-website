/**
 * All configuration comes from environment variables. Nothing about a particular machine
 * (addresses, account names, keys) belongs in this repository: see .env.example.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_INSTANCE, INSTANCE_NAME } from './hermes/install.ts';
import type { Mode } from './lab/contract.ts';

export interface AppConfig {
  mode: Mode;
  host: string;
  port: number;
  /** Public origin of the site, without a trailing slash. Decides whether cookies are Secure. */
  publicBaseUrl: string;
  dataDir: string;
  databasePath: string;
  /** Where prepared snapshots are written for the lab to read. */
  snapshotDir: string;
  /**
   * SNAPSHOT_SHARED_GROUP: when true, snapshots are group-readable (directory 2750, archives 0640)
   * so a worker running under another account in the directory's group can read them. Off (or
   * absent): directory 0700, archives 0600, for a worker under the website's own account.
   * Needs a snapshot directory that does not overlap the data directory, in a place other accounts
   * cannot change, and a data directory that is private (0700).
   */
  snapshotSharedGroup?: boolean;
  /** Signs the short-lived sign-in state cookie. */
  sessionSecret: string;
  sessionTtlSeconds: number;
  /** 32 bytes, base64. Encrypts GitHub tokens at rest. Null in fixture mode. */
  tokenEncryptionKey: string | null;
  github: {
    appSlug: string | null;
    clientId: string | null;
    clientSecret: string | null;
    apiBaseUrl: string;
    webBaseUrl: string;
    /** Lower-case GitHub logins. In live mode only these accounts can sign in, unless `anyAccount` is set. */
    allowedLogins: string[];
    /**
     * True when ALLOWED_GITHUB_LOGINS is "*": every GitHub account may sign in (live mode).
     * Absent or false with an empty list means nobody: an empty list never opens the site.
     */
    anyAccount?: boolean;
    /** Lower-case "owner/name" entries. Only these can be reviewed in live mode. */
    approvedRepos: string[];
    /** True when APPROVED_REPOS is "*": any repository the app is installed on and the signed-in account can read. */
    approveAnyRepo: boolean;
    /** Refuse snapshots larger than this many bytes (compressed). */
    maxSnapshotBytes: number;
  };
  lab: {
    /** Base URL of the lab worker. Null in fixture mode, where the lab runs in process. */
    url: string | null;
    sharedSecret: string | null;
    requestTimeoutMs: number;
    /** How often the website polls the lab for active runs. */
    pollIntervalMs: number;
  };
  reviews: {
    /** How many reviews one user may have waiting or running at a time, over all of their projects. */
    maxActivePerUser: number;
  };
  model: ModelConfig;
  traffic: TrafficConfig;
  hermes: HermesConfig;
}

/**
 * Local models that write user input for the input-logging check. Every name is served by the
 * model server at MODEL_BASE_URL. Empty means the check is skipped.
 */
export interface TrafficConfig {
  models: string[];
}

/**
 * Personal Hermes agents (live mode, optional). When `baseUrl` is set, the assistant of each
 * user and project is a Hermes agent with its own home; otherwise the assistant talks to the
 * model directly.
 */
/**
 * How the agent host keeps one user's agents away from another's:
 *  - `profiles`: every agent is a Hermes profile under one account, behind one gateway.
 *    Hermes does not treat profiles as a wall between users; fit for people who trust each other.
 *  - `containers`: every user has a container of their own, reached through the agent door.
 */
export type AgentIsolation = 'profiles' | 'containers';

export interface HermesConfig {
  isolation: AgentIsolation;
  /**
   * Origin of the Hermes gateway's API server, without /v1; with `containers`, the address
   * the agent door is published on. Null means "no agents".
   */
  baseUrl: string | null;
  /** The gateway's API key, for Hermes versions where one key covers every agent. */
  apiKey: string | null;
  /**
   * For Hermes versions with one key per agent: the secret those keys are derived from.
   * With `containers`: the secret every user container's key is derived from (required).
   */
  agentKeySecret: string | null;
  /** Base URL and shared secret of the agent manager (src/hermes/manager-main.ts). */
  managerUrl: string | null;
  managerSecret: string | null;
  managerTimeoutMs: number;
}

export interface AgentManagerConfig {
  host: string;
  port: number;
  sharedSecret: string;
  isolation: AgentIsolation;
  hermesBin: string;
  hermesHome: string;
  templateProfile: string;
  agentKeySecret: string | null;
  createTimeoutMs: number;
  /** Set exactly when `isolation` is `containers`. */
  containers: AgentContainersConfig | null;
}

/** What the agent manager needs to run one container per user (src/hermes/containers.ts). */
export interface AgentContainersConfig {
  dockerBin: string;
  /** Names what this install starts, apart from another install's on the same Docker. */
  instance: string;
  /** Where every user's storage is kept, one folder per user. */
  dataDir: string;
  agentImage: string;
  doorImage: string;
  /** Port on the loopback address the agent door is published on: the website's HERMES_BASE_URL. */
  doorPort: number;
  /** The model server the door passes model requests to, and the key it adds to them. */
  modelBaseUrl: string;
  modelApiKey: string | null;
  modelName: string;
  contextTokens: number;
  keySecret: string;
  idleMs: number;
  maxRunning: number;
  storageCapMb: number;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  startTimeoutMs: number;
}

export interface ModelConfig {
  /** OpenAI-compatible base URL ending in /v1. Null means "no model configured". */
  baseUrl: string | null;
  apiKey: string | null;
  name: string | null;
  /** Context window to budget prompts against. */
  contextTokens: number;
  /** Most tokens one reply may have. Null means no limit: the reply ends when the model stops, the context fills or the request times out. */
  maxOutputTokens: number | null;
  timeoutMs: number;
}

export interface WorkerConfig {
  host: string;
  port: number;
  workerId: string;
  sharedSecret: string;
  /** Where job records are kept so they survive a restart. */
  jobsDir: string;
  /** Where the website writes snapshots (read-only for the worker). */
  snapshotDir: string;
  /** Scratch space for extracted snapshots. Emptied per job. */
  workDir: string;
  maxAttempts: number;
  jobTimeoutMs: number;
  /** Whether apps with dependencies are started, with packages from the npm registry (see src/lab/dependencies.ts). */
  installDependencies: boolean;
  docker: {
    bin: string;
    /** Image the app under test and the probe run in. Must already be present; the lab never pulls. */
    runtimeImage: string;
    memory: string;
    cpus: string;
    pidsLimit: number;
    startupTimeoutMs: number;
  };
  model: ModelConfig;
  traffic: TrafficConfig;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string): string | null {
  const value = env[key]?.trim();
  return value ? value : null;
}

/** An on/off setting: `true`/`1` or `false`/`0`; absent means off. */
function flag(env: Env, key: string): boolean {
  const value = str(env, key)?.toLowerCase() ?? null;
  if (value === null || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  throw new ConfigError(`${key} must be true or false`);
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = str(env, key);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${key} must be a whole number`);
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(`${key} must be between ${min} and ${max}`);
  return value;
}

/** A whole number of tokens, or "unlimited" (also the meaning of leaving it unset) for no limit. */
function outputLimit(env: Env, key: string): number | null {
  const raw = str(env, key);
  if (raw === null || raw.toLowerCase() === 'unlimited') return null;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${key} must be a whole number or "unlimited"`);
  const value = Number(raw);
  if (value < 256 || value > 4_000_000) throw new ConfigError(`${key} must be between 256 and 4000000, or "unlimited"`);
  return value;
}

function required(env: Env, key: string, why: string): string {
  const value = str(env, key);
  if (value === null) throw new ConfigError(`${key} is required ${why}`);
  return value;
}

function httpUrl(env: Env, key: string): string | null {
  const raw = str(env, key);
  if (raw === null) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${key} must be a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${key} must start with http:// or https://`);
  return raw.replace(/\/+$/, '');
}

/** A host name that stays on this machine. Plain http to it never crosses a network. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** An address credentials may be sent to: https, or plain http to this machine only (local stubs). */
export function isSecureEndpoint(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/** The GitHub instance accounts and repositories come from, in one spelling: the API address without a trailing slash. */
export function githubIssuer(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * A GitHub endpoint. The OAuth client secret, refresh tokens and user tokens go to these
 * addresses, so plain http is refused unless it stays on this machine.
 */
function githubUrl(env: Env, key: string): string | null {
  const value = plainHttpUrl(env, key);
  if (value !== null && !isSecureEndpoint(value)) throw new ConfigError(`${key} must start with https:// (plain http is only accepted for a loopback address)`);
  return value;
}

/** Where a path really leads: links are followed, also a link to something that does not exist yet. */
export function realTarget(target: string, linksLeft = 40): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch {
    // Not there (yet), or not readable: resolve the part above it instead.
  }
  const parent = path.dirname(absolute);
  if (parent === absolute) return absolute;
  const here = path.join(realTarget(parent, linksLeft), path.basename(absolute));
  if (linksLeft === 0) return here;
  let link: string;
  try {
    link = fs.readlinkSync(here);
  } catch {
    return here;
  }
  return realTarget(path.resolve(path.dirname(here), link), linksLeft - 1);
}

/** Device and inode, so that one directory reached by two names (a bind mount, other letter case) is recognised. */
function fileIdentity(target: string): string | null {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/** True when `outer` is `inner` or a directory above it. Both are real paths. */
function isOrContains(outer: string, inner: string): boolean {
  const identity = fileIdentity(outer);
  for (let current = inner; ; current = path.dirname(current)) {
    if (current === outer || (identity !== null && fileIdentity(current) === identity)) return true;
    if (current === path.dirname(current)) return false;
  }
}

type DataPlaces = Pick<AppConfig, 'dataDir' | 'databasePath'>;

function overlapError(): ConfigError {
  return new ConfigError(
    'SNAPSHOT_SHARED_GROUP=true would open the website\'s database to the group, because SNAPSHOT_DIR and DATA_DIR overlap: ' +
      'set SNAPSHOT_DIR to a directory of its own that is outside DATA_DIR and does not contain it',
  );
}

/**
 * Refuses to give a group access to `dir` when that would open the website's own data. The
 * database (sessions, encrypted GitHub tokens, every user's reports) is protected only by the mode
 * of the data directory, so a directory opened to the group must not be the data directory or hold
 * it or the database file, and must not lie inside it, where the group could only get by opening
 * the data directory too.
 */
export function assertShareableWithGroup(dir: string, config: DataPlaces): void {
  const target = realTarget(dir);
  const dataDir = realTarget(config.dataDir);
  const exposed =
    isOrContains(target, dataDir) ||
    isOrContains(dataDir, target) ||
    (config.databasePath !== ':memory:' && isOrContains(target, realTarget(config.databasePath)));
  if (exposed) throw overlapError();
}

/**
 * The same refusal for a directory that is already open, by its device and inode: a path can lead
 * somewhere else by the time it is used, an open directory cannot.
 */
export function assertOpenedDirShareable(opened: { dev: bigint; ino: bigint }, config: DataPlaces): void {
  const identity = `${opened.dev}:${opened.ino}`;
  const places = [config.dataDir, ...(config.databasePath === ':memory:' ? [] : [config.databasePath])];
  for (const place of places) {
    for (let current = realTarget(place); ; current = path.dirname(current)) {
      if (fileIdentity(current) === identity) throw overlapError();
      if (current === path.dirname(current)) break;
    }
  }
}

/** What is at a path, or null when nothing is there (yet). Anything else that hides it is an error, not "nothing". */
function inspect(target: string, stat: (target: string) => fs.Stats): fs.Stats | null {
  try {
    return stat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null;
    throw new ConfigError(`SNAPSHOT_SHARED_GROUP=true needs to check the permissions of ${target}, and the website cannot (${code ?? 'unknown error'})`);
  }
}

/**
 * Comparing paths cannot see every way to the data directory: a bind mount hides where it really
 * lies, which may be inside the snapshot directory. So its own mode has to keep the group out,
 * wherever it is. The website refuses instead of changing the mode, because an operator may have
 * opened the directory on purpose (for a backup, say) and should learn why that has to change.
 */
function assertDataPrivate(config: DataPlaces): void {
  const dirs = new Set([realTarget(config.dataDir)]);
  if (config.databasePath !== ':memory:') dirs.add(path.dirname(realTarget(config.databasePath)));
  for (const dir of dirs) {
    const stat = inspect(dir, fs.statSync);
    if (stat === null || (stat.mode & 0o077) === 0) continue; // the website creates a missing one as 0700
    throw new ConfigError(
      `SNAPSHOT_SHARED_GROUP=true needs a private data directory, but ${dir}, which holds the website's data, has mode ${(stat.mode & 0o777).toString(8).padStart(3, '0')}: ` +
        'make it private to the website\'s account (chmod 700)',
    );
  }
}

/**
 * Whoever may rename entries in the directory that holds the snapshot directory can put something
 * else in its place at any moment. Only the website's account and root may be able to do that.
 * With the sticky bit, writing there is not enough to rename an entry of another account.
 */
export function assertHolderProtected(holder: string): void {
  const stat = inspect(holder, fs.statSync);
  if (stat === null) return;
  const foreign = stat.uid !== 0 && stat.uid !== process.getuid?.();
  if (!foreign && ((stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0)) return;
  throw new ConfigError(
    `SNAPSHOT_SHARED_GROUP=true needs SNAPSHOT_DIR in a directory that only the website's account or root can change, but ${holder} ` +
      `${foreign ? 'belongs to another account' : 'is writable by its group or by everyone'}, which could replace the snapshot directory: ` +
      'make it owned by root or the website\'s account and not writable by others (chmod go-w), or move SNAPSHOT_DIR',
  );
}

/** Why a directory that should be opened to the group is not one the website may open. */
export function notOwnDirectoryError(dir: string, reason: 'link' | 'owner'): ConfigError {
  return new ConfigError(
    reason === 'link'
      ? `SNAPSHOT_SHARED_GROUP=true needs a real directory, but ${dir} is a link or not a directory: set SNAPSHOT_DIR to the directory itself`
      : `SNAPSHOT_SHARED_GROUP=true needs a snapshot directory owned by the website's account, but ${dir} belongs to another account: change its owner (chown), or set SNAPSHOT_DIR to another directory`,
  );
}

/**
 * Everything a snapshot directory shared with a group needs. Checked at start-up, so that the
 * operator hears about it at once, and again before each snapshot, because directories can change
 * while the website runs.
 */
export function assertSharedSnapshotSetup(config: DataPlaces & Pick<AppConfig, 'snapshotDir'>): void {
  const target = path.resolve(config.snapshotDir);
  assertShareableWithGroup(target, config);
  assertDataPrivate(config);
  let holder = path.dirname(target);
  while (holder !== path.dirname(holder) && inspect(holder, fs.statSync) === null) holder = path.dirname(holder);
  assertHolderProtected(holder);
  const existing = inspect(target, fs.lstatSync);
  if (existing === null) return;
  if (!existing.isDirectory()) throw notOwnDirectoryError(target, 'link');
  if (existing.uid !== process.getuid?.()) throw notOwnDirectoryError(target, 'owner');
}

/** The secret between the website and the lab worker. One rule for both, so neither accepts a value the other refuses. */
function labSharedSecret(env: Env, why: string): string {
  const secret = required(env, 'LAB_SHARED_SECRET', why);
  if (secret.length < 32) throw new ConfigError('LAB_SHARED_SECRET must be at least 32 characters');
  return secret;
}

/** The full context window of the first model the project uses (1,048,576 tokens). */
export const DEFAULT_MODEL_CONTEXT_TOKENS = 1_048_576;

/** One review runs at a time on the whole site, so this is also how long one user can hold up the others. */
export const DEFAULT_MAX_ACTIVE_REVIEWS = 3;

export function loadModelConfig(env: Env): ModelConfig {
  return {
    baseUrl: httpUrl(env, 'MODEL_BASE_URL'),
    apiKey: str(env, 'MODEL_API_KEY'),
    name: str(env, 'MODEL_NAME'),
    contextTokens: int(env, 'MODEL_CONTEXT_TOKENS', DEFAULT_MODEL_CONTEXT_TOKENS, 4096, 4_000_000),
    maxOutputTokens: outputLimit(env, 'MODEL_MAX_OUTPUT_TOKENS'),
    timeoutMs: int(env, 'MODEL_TIMEOUT_MS', 600_000, 1000, 3_600_000),
  };
}

export const MAX_TRAFFIC_MODELS = 6;
const TRAFFIC_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,199}$/;

export function loadTrafficConfig(env: Env, model: ModelConfig): TrafficConfig {
  const models = (str(env, 'TRAFFIC_MODELS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (models.length === 0) return { models: [] };
  if (model.baseUrl === null) throw new ConfigError('TRAFFIC_MODELS needs MODEL_BASE_URL: the models are served by that model server');
  if (models.length > MAX_TRAFFIC_MODELS) throw new ConfigError(`TRAFFIC_MODELS can name at most ${MAX_TRAFFIC_MODELS} models`);
  for (const name of models) {
    if (!TRAFFIC_MODEL_NAME.test(name)) throw new ConfigError(`TRAFFIC_MODELS entry "${name}" is not a model name`);
  }
  if (new Set(models).size !== models.length) throw new ConfigError('TRAFFIC_MODELS names a model more than once');
  return { models };
}

function loadMode(env: Env): Mode {
  const mode = str(env, 'APP_MODE') ?? 'fixture';
  if (mode !== 'fixture' && mode !== 'live') throw new ConfigError('APP_MODE must be "fixture" or "live"');
  return mode;
}

export function loadAppConfig(env: Env = process.env): AppConfig {
  const mode = loadMode(env);
  const live = mode === 'live';
  const port = int(env, 'PORT', 3000, 1, 65535);
  const host = str(env, 'HOST') ?? '127.0.0.1';
  const publicBaseUrl = httpUrl(env, 'PUBLIC_BASE_URL') ?? `http://localhost:${port}`;
  const dataDir = path.resolve(str(env, 'DATA_DIR') ?? './data');

  let sessionSecret = str(env, 'SESSION_SECRET');
  if (sessionSecret === null) {
    if (live) throw new ConfigError('SESSION_SECRET is required in live mode');
    sessionSecret = randomBytes(32).toString('hex'); // fixture mode: new secret each start
  }
  if (sessionSecret.length < 32) throw new ConfigError('SESSION_SECRET must be at least 32 characters');

  let tokenEncryptionKey: string | null = null;
  if (live) {
    tokenEncryptionKey = required(env, 'TOKEN_ENCRYPTION_KEY', 'in live mode');
    if (Buffer.from(tokenEncryptionKey, 'base64').length !== 32) {
      throw new ConfigError('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
    }
  }

  const approvedEntries = (str(env, 'APPROVED_REPOS') ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const approveAnyRepo = approvedEntries.includes('*');
  if (approveAnyRepo && approvedEntries.length > 1) throw new ConfigError('APPROVED_REPOS must be either "*" on its own or a list of owner/name entries');
  const approvedRepos = approveAnyRepo ? [] : approvedEntries;
  const loginEntries = (str(env, 'ALLOWED_GITHUB_LOGINS') ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const anyAccount = loginEntries.includes('*');
  if (anyAccount && loginEntries.length > 1) throw new ConfigError('ALLOWED_GITHUB_LOGINS must be either "*" on its own or a list of GitHub user names');
  const allowedLogins = anyAccount ? [] : loginEntries;
  for (const entry of live ? allowedLogins : []) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(entry)) throw new ConfigError(`ALLOWED_GITHUB_LOGINS entry "${entry}" must be a GitHub user name`);
  }
  for (const entry of approvedRepos) {
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(entry)) throw new ConfigError(`APPROVED_REPOS entry "${entry}" must look like owner/name`);
  }
  // Letting every GitHub account in is a choice the operator makes on purpose ("*"), never what
  // an empty list means: removing the last tester must not open the site to everyone.
  if (live && !anyAccount && allowedLogins.length === 0) {
    throw new ConfigError('ALLOWED_GITHUB_LOGINS is required in live mode: list the GitHub user names that may sign in, or set it to "*" to let any GitHub account sign in');
  }
  // Every repository is only acceptable when the people who can sign in are named.
  if (live && approveAnyRepo && allowedLogins.length === 0) {
    throw new ConfigError('APPROVED_REPOS="*" needs an invite list: set ALLOWED_GITHUB_LOGINS to GitHub user names, not "*"');
  }

  const model = loadModelConfig(env);

  const databasePath = path.join(dataDir, mode === 'fixture' ? 'fixture.db' : 'app.db');
  const snapshotDir = path.resolve(str(env, 'SNAPSHOT_DIR') ?? path.join(dataDir, 'snapshots'));
  const snapshotSharedGroup = flag(env, 'SNAPSHOT_SHARED_GROUP');
  // Fixture mode writes no snapshots, so there the setting changes nothing.
  if (live && snapshotSharedGroup) assertSharedSnapshotSetup({ snapshotDir, dataDir, databasePath });

  return {
    mode,
    host,
    port,
    publicBaseUrl,
    dataDir,
    databasePath,
    snapshotDir,
    snapshotSharedGroup,
    sessionSecret,
    sessionTtlSeconds: int(env, 'SESSION_TTL_SECONDS', 60 * 60 * 12, 300, 60 * 60 * 24 * 30),
    tokenEncryptionKey,
    github: {
      appSlug: live ? required(env, 'GITHUB_APP_SLUG', 'in live mode') : null,
      clientId: live ? required(env, 'GITHUB_CLIENT_ID', 'in live mode') : null,
      clientSecret: live ? required(env, 'GITHUB_CLIENT_SECRET', 'in live mode') : null,
      apiBaseUrl: githubUrl(env, 'GITHUB_API_BASE_URL') ?? 'https://api.github.com',
      webBaseUrl: githubUrl(env, 'GITHUB_WEB_BASE_URL') ?? 'https://github.com',
      allowedLogins,
      anyAccount: live && anyAccount,
      approvedRepos,
      approveAnyRepo,
      maxSnapshotBytes: int(env, 'MAX_SNAPSHOT_BYTES', 50 * 1024 * 1024, 1024, 2 * 1024 * 1024 * 1024),
    },
    lab: {
      url: live ? (httpUrl(env, 'LAB_URL') ?? required(env, 'LAB_URL', 'in live mode')) : null,
      sharedSecret: live ? labSharedSecret(env, 'in live mode') : null,
      requestTimeoutMs: int(env, 'LAB_REQUEST_TIMEOUT_MS', 10_000, 100, 120_000),
      pollIntervalMs: int(env, 'LAB_POLL_INTERVAL_MS', 2000, 50, 60_000),
    },
    reviews: { maxActivePerUser: int(env, 'MAX_ACTIVE_REVIEWS_PER_USER', DEFAULT_MAX_ACTIVE_REVIEWS, 1, 100) },
    model,
    traffic: loadTrafficConfig(env, model),
    hermes: loadHermesConfig(env, live),
  };
}

function agentKeySecret(env: Env): string | null {
  const secret = str(env, 'HERMES_AGENT_KEY_SECRET');
  if (secret !== null && secret.length < 32) throw new ConfigError('HERMES_AGENT_KEY_SECRET must be at least 32 characters');
  return secret;
}

/** An address the site appends its own paths to: no credentials, query or fragment in it. */
function plainHttpUrl(env: Env, key: string): string | null {
  const value = httpUrl(env, key);
  if (value === null) return null;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new ConfigError(`${key} must not contain credentials, a query or a fragment`);
  return value;
}

/** Settings that only mean something together with HERMES_BASE_URL. */
const AGENT_SETTINGS = ['HERMES_API_KEY', 'HERMES_AGENT_KEY_SECRET', 'AGENT_MANAGER_URL', 'AGENT_MANAGER_SECRET'];

/** Today's way is the default, so that new code changes nothing until an operator asks for containers. */
function agentIsolation(env: Env): AgentIsolation {
  const value = str(env, 'AGENT_ISOLATION') ?? 'profiles';
  if (value !== 'profiles' && value !== 'containers') throw new ConfigError('AGENT_ISOLATION must be "profiles" or "containers"');
  return value;
}

function loadHermesConfig(env: Env, live: boolean): HermesConfig {
  const none: HermesConfig = { isolation: 'profiles', baseUrl: null, apiKey: null, agentKeySecret: null, managerUrl: null, managerSecret: null, managerTimeoutMs: 150_000 };
  if (!live) return none;
  const isolation = agentIsolation(env);
  const baseUrl = plainHttpUrl(env, 'HERMES_BASE_URL');
  if (baseUrl === null) {
    // Half a set-up must not quietly become "no agents, use the bare model".
    const stray = AGENT_SETTINGS.filter((key) => str(env, key) !== null);
    if (stray.length > 0) throw new ConfigError(`${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} set but HERMES_BASE_URL is not: set it, or remove ${stray.length === 1 ? 'that setting' : 'those settings'}`);
    if (isolation === 'containers') throw new ConfigError('AGENT_ISOLATION is "containers" but HERMES_BASE_URL is not set: set it to the address of the agent door, or remove AGENT_ISOLATION');
    return none;
  }
  if (/\/v1$/.test(baseUrl)) throw new ConfigError('HERMES_BASE_URL is the gateway address without /v1');
  const apiKey = str(env, 'HERMES_API_KEY');
  const keySecret = agentKeySecret(env);
  if (apiKey === null && keySecret === null) throw new ConfigError('HERMES_API_KEY or HERMES_AGENT_KEY_SECRET is required when HERMES_BASE_URL is set');
  if (apiKey !== null && keySecret !== null) throw new ConfigError('Set HERMES_API_KEY or HERMES_AGENT_KEY_SECRET, not both');
  if (apiKey !== null && apiKey.length < 16) throw new ConfigError('HERMES_API_KEY must be at least 16 characters');
  // One key for every container would undo what the containers are for.
  if (isolation === 'containers' && keySecret === null) throw new ConfigError('AGENT_ISOLATION is "containers": set HERMES_AGENT_KEY_SECRET (and not HERMES_API_KEY), the same value as on the agent manager');
  const managerSecret = required(env, 'AGENT_MANAGER_SECRET', 'when HERMES_BASE_URL is set');
  if (managerSecret.length < 32) throw new ConfigError('AGENT_MANAGER_SECRET must be at least 32 characters');
  return {
    isolation,
    baseUrl,
    apiKey,
    agentKeySecret: keySecret,
    managerUrl: plainHttpUrl(env, 'AGENT_MANAGER_URL') ?? required(env, 'AGENT_MANAGER_URL', 'when HERMES_BASE_URL is set'),
    managerSecret,
    managerTimeoutMs: int(env, 'AGENT_MANAGER_TIMEOUT_MS', 150_000, 1000, 600_000),
  };
}

export function loadAgentManagerConfig(env: Env = process.env): AgentManagerConfig {
  const sharedSecret = required(env, 'AGENT_MANAGER_SECRET', 'for the agent manager');
  if (sharedSecret.length < 32) throw new ConfigError('AGENT_MANAGER_SECRET must be at least 32 characters');
  const home = str(env, 'HERMES_HOME') ?? (str(env, 'HOME') ? path.join(str(env, 'HOME') as string, '.hermes') : null);
  if (home === null) throw new ConfigError('HERMES_HOME is required for the agent manager');
  const templateProfile = str(env, 'HERMES_TEMPLATE_PROFILE') ?? 'bugfinder-template';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(templateProfile)) throw new ConfigError('HERMES_TEMPLATE_PROFILE must be a Hermes profile name');
  // "default" is Hermes' own home, with its full set of tools: never a template for agents.
  if (templateProfile === 'default' || /^bfp?-/.test(templateProfile)) throw new ConfigError('HERMES_TEMPLATE_PROFILE must name a profile made for this purpose, not "default" or an agent');
  const isolation = agentIsolation(env);
  const keySecret = agentKeySecret(env);
  return {
    host: str(env, 'AGENT_MANAGER_HOST') ?? '127.0.0.1',
    port: int(env, 'AGENT_MANAGER_PORT', 3200, 1, 65535),
    sharedSecret,
    isolation,
    hermesBin: str(env, 'HERMES_BIN') ?? 'hermes',
    hermesHome: path.resolve(home),
    templateProfile,
    agentKeySecret: keySecret,
    createTimeoutMs: int(env, 'HERMES_CREATE_TIMEOUT_MS', 120_000, 1000, 600_000),
    containers: isolation === 'containers' ? loadAgentContainersConfig(env, keySecret) : null,
  };
}

const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._\/-]{0,199}(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/;

function loadAgentContainersConfig(env: Env, keySecret: string | null): AgentContainersConfig {
  const why = 'when AGENT_ISOLATION is "containers"';
  if (keySecret === null) throw new ConfigError(`HERMES_AGENT_KEY_SECRET is required ${why}: every container's key is derived from it`);
  const model = loadModelConfig(env);
  // The door passes model requests on by itself, so the manager must know where to and as what.
  if (model.baseUrl === null) throw new ConfigError(`MODEL_BASE_URL is required ${why}: the agent door passes model requests there`);
  const modelUrl = new URL(model.baseUrl);
  if (modelUrl.username || modelUrl.password || modelUrl.search || modelUrl.hash) throw new ConfigError('MODEL_BASE_URL must not contain credentials, a query or a fragment');
  // Inside the door's container, "this machine" is the container itself.
  if (['localhost', '127.0.0.1', '[::1]'].includes(modelUrl.hostname)) throw new ConfigError(`MODEL_BASE_URL points at this machine's loopback address, which the agent door cannot reach from its container: use an address of the model server that other machines can reach`);
  if (model.name === null) throw new ConfigError(`MODEL_NAME is required ${why}: every agent is set up to ask for it`);
  if (!TRAFFIC_MODEL_NAME.test(model.name)) throw new ConfigError('MODEL_NAME is not a model name');
  const image = (key: string, fallback: string) => {
    const value = str(env, key) ?? fallback;
    if (!DOCKER_IMAGE.test(value)) throw new ConfigError(`${key} must be the name of a Docker image`);
    return value;
  };
  const cpus = Number(str(env, 'AGENT_CPUS') ?? '1');
  if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > 64) throw new ConfigError('AGENT_CPUS must be a number between 0.1 and 64');
  const instance = str(env, 'AGENT_INSTANCE') ?? DEFAULT_INSTANCE;
  if (!INSTANCE_NAME.test(instance)) throw new ConfigError('AGENT_INSTANCE must be at most 31 lowercase letters, digits and dashes, starting with a letter');
  return {
    dockerBin: str(env, 'DOCKER_BIN') ?? 'docker',
    instance,
    dataDir: path.resolve(required(env, 'AGENT_DATA_DIR', why)),
    agentImage: image('AGENT_IMAGE', 'bugfinder-agent:0.19.0'),
    doorImage: image('AGENT_DOOR_IMAGE', 'bugfinder-door:1'),
    doorPort: int(env, 'AGENT_DOOR_PORT', 8643, 1, 65535),
    modelBaseUrl: model.baseUrl,
    modelApiKey: model.apiKey,
    modelName: model.name,
    contextTokens: model.contextTokens,
    keySecret,
    idleMs: int(env, 'AGENT_IDLE_MS', 600_000, 30_000, 86_400_000),
    maxRunning: int(env, 'AGENT_MAX_RUNNING', 3, 1, 100),
    storageCapMb: int(env, 'AGENT_STORAGE_CAP_MB', 3072, 16, 1_048_576),
    memoryMb: int(env, 'AGENT_MEMORY_MB', 400, 128, 65_536),
    cpus,
    pidsLimit: int(env, 'AGENT_PIDS_LIMIT', 256, 32, 4096),
    startTimeoutMs: int(env, 'AGENT_START_TIMEOUT_MS', 60_000, 5000, 600_000),
  };
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const dataDir = path.resolve(str(env, 'DATA_DIR') ?? './data');
  const sharedSecret = labSharedSecret(env, 'for the lab worker');
  const model = loadModelConfig(env);
  return {
    host: str(env, 'LAB_HOST') ?? '127.0.0.1',
    port: int(env, 'LAB_PORT', 3100, 1, 65535),
    workerId: str(env, 'LAB_WORKER_ID') ?? 'lab-1',
    sharedSecret,
    jobsDir: path.resolve(str(env, 'LAB_JOBS_DIR') ?? path.join(dataDir, 'lab-jobs')),
    snapshotDir: path.resolve(str(env, 'SNAPSHOT_DIR') ?? path.join(dataDir, 'snapshots')),
    workDir: path.resolve(str(env, 'LAB_WORK_DIR') ?? path.join(dataDir, 'lab-work')),
    maxAttempts: int(env, 'LAB_MAX_ATTEMPTS', 2, 1, 5),
    jobTimeoutMs: int(env, 'LAB_JOB_TIMEOUT_MS', 900_000, 1000, 3_600_000),
    installDependencies: str(env, 'LAB_INSTALL_DEPENDENCIES') === null || flag(env, 'LAB_INSTALL_DEPENDENCIES'),
    docker: {
      bin: str(env, 'LAB_DOCKER_BIN') ?? 'docker',
      runtimeImage: str(env, 'LAB_RUNTIME_IMAGE') ?? 'node:22-slim',
      memory: str(env, 'LAB_APP_MEMORY') ?? '512m',
      cpus: str(env, 'LAB_APP_CPUS') ?? '1',
      pidsLimit: int(env, 'LAB_APP_PIDS', 128, 16, 4096),
      startupTimeoutMs: int(env, 'LAB_APP_STARTUP_TIMEOUT_MS', 20_000, 1000, 300_000),
    },
    model,
    traffic: loadTrafficConfig(env, model),
  };
}
