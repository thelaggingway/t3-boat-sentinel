import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { shellQuote } from "./providers/boat-api.ts";

/**
 * Self-hosted Bouncer (thelaggingway/bouncer) delegated Ed25519 token minter and
 * ephemeral `/dev/shm` sandbox bootstrap.
 *
 * Wire format matches `bouncer/internal/gw/gw.go` byte-for-byte:
 *   domain  = "bouncer-token-v1\n"
 *   payload = JSON({ id, p, b, iat, exp })
 *   token   = "gwt1." + base64url(payload) + "." + base64url(ed25519.Sign(priv, domain + payload))
 *
 * Security invariants:
 * - Tokens are minted locally on the Sentinel host using a project-scoped Ed25519 ControlKey
 *   authorized in Bouncer's bundle (`gwctl control add <pub> --projects <project> --max-ttl <ttl>`),
 *   so `gwcp` on `noble-meerkat` remains strictly ring-fenced and unreachable from Sentinel.
 * - Inside each sandbox VM, ALL token-bearing files (`env.systemd`, `env.sh`, `gitconfig`,
 *   `ca.pem`, `shims/gh`, `pi-models.json`, `opencode.json`) live strictly under
 *   `/dev/shm/.t3-sentinel-auth/bouncer/` (0700/0600 tmpfs). Persistent `~/.gitconfig` and
 *   `~/.bashrc` never contain a token, and global `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` are never set.
 * - `CLAUDE_CODE_OAUTH_TOKEN` is intentionally NEVER routed through Bouncer reverse mode.
 */

export const BOUNCER_TOKEN_DOMAIN = "bouncer-token-v1\n";
export const BOUNCER_TOKEN_PREFIX = "gwt1.";
export const BOUNCER_TMPFS_DIR = "/dev/shm/.t3-sentinel-auth/bouncer";

// PKCS#8 DER prefix for a raw 32-byte Ed25519 private seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
// SPKI DER prefix for a raw 32-byte Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface BouncerClaims {
  id: string;
  p: string;
  b: string;
  iat: number;
  exp: number;
}

export interface BouncerBifrostConfig {
  /** Bouncer secret name for the Bifrost virtual key (e.g. "BIFROST_API_KEY"). */
  secretName: string;
  /** Placeholder exported into the VM env (default `gw_ph_<secretName>`). */
  placeholder?: string;
  /** Optional model IDs to pre-seed in Pi / OpenCode configs. */
  models?: string[];
  /** Provider ID in Pi / OpenCode config (default "bifrost"). */
  providerId?: string;
}

export interface BouncerConfig {
  /** Enable per-VM delegated Bouncer credential injection. */
  enabled: boolean;
  /** Bouncer project/folder name the delegated ControlKey is authorized for (e.g. "instabox-t3"). */
  project: string;
  /** Path to the 0600 Ed25519 control private key on Sentinel (raw 32/64-byte base64 or PKCS#8 PEM). */
  controlKeyFile: string;
  /** Public HTTPS reverse-mode base URL of gwd (e.g. "https://bouncer.laggingway.com"). */
  reverseUrl: string;
  /** Optional public HTTPS selective-MITM proxy URL of gwd (e.g. "https://proxy.laggingway.com:8443") for shims like `gh`. */
  proxyUrl?: string;
  /** Token lifetime in seconds (must not exceed the ControlKey's bundle MaxTTL; default 14400 = 4h). */
  tokenTtlSecs?: number;
  /** Secret name in Bouncer for GitHub (`git` reverse-mode + `gh` shim). Set empty/omit to disable. */
  githubSecretName?: string;
  /** Optional explicit placeholder map (`SECRET_NAME -> gw_ph_...`). Missing entries default to `gw_ph_<NAME>`. */
  placeholders?: Record<string, string>;
  /** Static API-key secrets to expose via reverse mode (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). Never `CLAUDE_CODE_OAUTH_TOKEN`. */
  reverseSecrets?: string[];
  /** Explicit Bifrost reverse-mode configuration for Pi & OpenCode. */
  bifrost?: BouncerBifrostConfig;
  /** CLI tools to wrap with scoped proxy shims (default `["gh"]` when `proxyUrl` and `githubSecretName` are set). */
  shims?: string[];
}

export interface GeneratedControlKeypair {
  /** Base64-encoded 32-byte raw Ed25519 public key for `gwctl control add <pub> --projects <p> --max-ttl <ttl>`. */
  publicKeyBase64: string;
  /** Base64-encoded 32-byte raw Ed25519 seed (store 0600 on Sentinel). */
  privateSeedBase64: string;
}

const DEFAULT_NO_PROXY =
  "localhost,127.0.0.1,::1,objects.githubusercontent.com,codeload.github.com," +
  "cdn-lfs.huggingface.co,cdn-lfs-us-1.huggingface.co,cas-bridge.xethub.hf.co," +
  "cas-server.xethub.hf.co,transfer.xethub.hf.co,registry.npmjs.org,pypi.org," +
  "files.pythonhosted.org,proxy.golang.org";

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(s: string): Buffer {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

/** Generates a fresh Ed25519 keypair in Bouncer's exact raw-base64 key format. */
export function generateBouncerControlKeypair(): GeneratedControlKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const rawPub = spki.subarray(spki.length - 32);
  const rawSeed = pkcs8.subarray(pkcs8.length - 32);
  return {
    publicKeyBase64: rawPub.toString("base64"),
    privateSeedBase64: rawSeed.toString("base64"),
  };
}

/** Writes a newly generated control keypair's private seed (0600) if missing, returning the public key. */
export function ensureBouncerControlKeyFile(keyFilePath: string): { publicKeyBase64: string; created: boolean } {
  if (existsSync(keyFilePath)) {
    const priv = loadEd25519PrivateKey(readFileSync(keyFilePath, "utf8"));
    const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
    return { publicKeyBase64: pub.subarray(pub.length - 32).toString("base64"), created: false };
  }
  const kp = generateBouncerControlKeypair();
  mkdirSync(dirname(keyFilePath), { recursive: true, mode: 0o700 });
  writeFileSync(keyFilePath, `${kp.privateSeedBase64}\n`, { mode: 0o600 });
  chmodSync(keyFilePath, 0o600);
  return { publicKeyBase64: kp.publicKeyBase64, created: true };
}

/**
 * Loads an Ed25519 private key from:
 * - PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`),
 * - Go's `ed25519.PrivateKey` base64 (64 bytes: 32-byte seed + 32-byte pub), or
 * - Raw 32-byte Ed25519 seed base64 (what `gwcp keygen` / `generateBouncerControlKeypair` writes).
 */
export function loadEd25519PrivateKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("bouncer control key file is empty");
  if (trimmed.includes("-----BEGIN")) {
    return createPrivateKey(trimmed);
  }
  const decoded = Buffer.from(trimmed, "base64");
  let seed: Buffer;
  if (decoded.length === 32) {
    seed = decoded;
  } else if (decoded.length === 64) {
    seed = decoded.subarray(0, 32);
  } else {
    throw new Error(`bouncer control key must decode to 32 or 64 bytes, got ${decoded.length}`);
  }
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

export function loadEd25519PublicKey(base64Raw32: string): KeyObject {
  const decoded = Buffer.from(base64Raw32.trim(), "base64");
  if (decoded.length !== 32) {
    throw new Error(`bouncer public key must decode to 32 bytes, got ${decoded.length}`);
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]),
    format: "der",
    type: "spki",
  });
}

/** Mints a Bouncer box token (`gwt1.<b64url(payload)>.<b64url(sig)>`) compatible with `gw.ParseToken`. */
export function mintBouncerToken(
  privateKey: KeyObject,
  opts: {
    project: string;
    box: string;
    ttlSecs: number;
    id?: string;
    nowSecs?: number;
  },
): { token: string; claims: BouncerClaims } {
  const project = opts.project.trim();
  const box = opts.box.trim();
  if (!project) throw new Error("bouncer token project is required");
  if (!box) throw new Error("bouncer token box name is required");
  if (!Number.isInteger(opts.ttlSecs) || opts.ttlSecs < 60) {
    throw new Error(`bouncer token ttlSecs must be an integer >= 60, got ${opts.ttlSecs}`);
  }
  const now = opts.nowSecs ?? Math.floor(Date.now() / 1000);
  const claims: BouncerClaims = {
    id: opts.id ?? `t_${randomBytes(8).toString("hex")}`,
    p: project,
    b: box,
    iat: now,
    exp: now + opts.ttlSecs,
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8");
  const msg = Buffer.concat([Buffer.from(BOUNCER_TOKEN_DOMAIN, "utf8"), payload]);
  const sig = sign(null, msg, privateKey);
  const token = `${BOUNCER_TOKEN_PREFIX}${toBase64Url(payload)}.${toBase64Url(sig)}`;
  return { token, claims };
}

/** Verifies a Bouncer box token against an authorized 32-byte raw base64 public key. */
export function verifyBouncerToken(
  token: string,
  publicKeyBase64: string,
  opts: { project?: string; maxTtlSecs?: number; nowSecs?: number } = {},
): BouncerClaims {
  if (!token.startsWith(BOUNCER_TOKEN_PREFIX)) {
    throw new Error("invalid bouncer token prefix");
  }
  const rest = token.slice(BOUNCER_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) throw new Error("malformed bouncer token");
  const payload = fromBase64Url(rest.slice(0, dot));
  const sig = fromBase64Url(rest.slice(dot + 1));
  const pub = loadEd25519PublicKey(publicKeyBase64);
  const msg = Buffer.concat([Buffer.from(BOUNCER_TOKEN_DOMAIN, "utf8"), payload]);
  if (!verify(null, msg, pub, sig)) {
    throw new Error("bouncer token signature verification failed");
  }
  const claims = JSON.parse(payload.toString("utf8")) as BouncerClaims;
  const now = opts.nowSecs ?? Math.floor(Date.now() / 1000);
  if (opts.project && claims.p !== opts.project) {
    throw new Error(`bouncer token project mismatch: expected ${opts.project}, got ${claims.p}`);
  }
  if (opts.maxTtlSecs !== undefined && claims.exp - claims.iat > opts.maxTtlSecs) {
    throw new Error("bouncer token exceeds maxTtlSecs");
  }
  if (claims.iat > now + 300) throw new Error("bouncer token issued in the future");
  if (now >= claims.exp) throw new Error("bouncer token expired");
  return claims;
}

export class BouncerTokenSigner {
  private readonly privateKey: KeyObject;
  readonly publicKeyBase64: string;
  readonly defaultTtlSecs: number;

  constructor(private readonly cfg: BouncerConfig) {
    if (!cfg.enabled) throw new Error("BouncerTokenSigner created with bouncer disabled");
    this.privateKey = loadEd25519PrivateKey(readFileSync(cfg.controlKeyFile, "utf8"));
    const spki = createPublicKey(this.privateKey).export({ format: "der", type: "spki" });
    this.publicKeyBase64 = spki.subarray(spki.length - 32).toString("base64");
    this.defaultTtlSecs = cfg.tokenTtlSecs ?? 4 * 3600;
  }

  mintForSandbox(sandboxId: string, generation = 1, ttlSecs = this.defaultTtlSecs): { token: string; claims: BouncerClaims } {
    return mintBouncerToken(this.privateKey, {
      project: this.cfg.project,
      box: `${sandboxId}-g${generation}`,
      ttlSecs,
    });
  }
}

export interface BouncerBootstrapFiles {
  /** Systemd `EnvironmentFile=` (0600, no `export`, no global proxy). */
  envSystemd: string;
  /** POSIX shell exports (0600, sourced by supervisor/login shells). */
  envSh: string;
  /** Ephemeral gitconfig (0600, referenced via `GIT_CONFIG_GLOBAL`). */
  gitconfig: string | null;
  /** Ephemeral OpenCode config JSON referencing Bifrost via Bouncer reverse mode. */
  opencodeJson: string | null;
  /** Ephemeral Pi models JSON referencing Bifrost via Bouncer reverse mode. */
  piModelsJson: string | null;
  /** Secret-free Pi extension dynamically discovering Bifrost models from BIFROST_BASE_URL. */
  piBifrostExtension: string | null;
  /** Secret-free OpenCode plugin dynamically discovering Bifrost models from BIFROST_BASE_URL. */
  opencodeBifrostPlugin: string | null;
  /** Narrow proxy shim scripts (`gh`, etc.) using selective MITM `:8443` + `/dev/shm` CA bundle. */
  shims: Record<string, string>;
}

const SAFE_ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_TOOL_NAME = /^[a-z][a-z0-9._-]{0,31}$/;

function assertEnvName(name: string): string {
  if (!SAFE_ENV_NAME.test(name)) throw new Error(`Unsafe bouncer secret/env name: ${name}`);
  return name;
}

function systemdQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("Refusing multiline value in systemd EnvironmentFile");
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function placeholderFor(cfg: BouncerConfig, secretName: string): string {
  return cfg.placeholders?.[secretName]?.trim() || `gw_ph_${secretName}`;
}

/**
 * Generates all ephemeral `/dev/shm/.t3-sentinel-auth/bouncer/` files for one VM generation.
 * Never touches `~/.gitconfig`, never exports global `HTTPS_PROXY`, and never redirects
 * `CLAUDE_CODE_OAUTH_TOKEN` through Bouncer reverse mode.
 */
export function buildBouncerBootstrapFiles(
  cfg: BouncerConfig,
  token: string,
  opts: { tmpfsDir?: string } = {},
): BouncerBootstrapFiles {
  const dir = opts.tmpfsDir ?? BOUNCER_TMPFS_DIR;
  const reverseBase = cfg.reverseUrl.replace(/\/+$/, "");
  const proxyBase = cfg.proxyUrl?.replace(/\/+$/, "");
  const envEntries = new Map<string, string>();

  const ghSecret = cfg.githubSecretName?.trim() || "";
  if (ghSecret) {
    assertEnvName(ghSecret);
    envEntries.set(ghSecret, placeholderFor(cfg, ghSecret));
  }

  for (const rawName of cfg.reverseSecrets ?? []) {
    const name = assertEnvName(rawName.trim());
    if (name === "CLAUDE_CODE_OAUTH_TOKEN") {
      throw new Error(
        "Refusing to route CLAUDE_CODE_OAUTH_TOKEN through Bouncer reverse mode; deliver it via InstaBox Org Secrets (--ai anthropic) directly to api.anthropic.com",
      );
    }
    const ph = placeholderFor(cfg, name);
    envEntries.set(name, ph);
    if (name === "ANTHROPIC_API_KEY") {
      envEntries.set("ANTHROPIC_BASE_URL", `${reverseBase}/t/${token}/p/${name}`);
    } else if (name === "OPENAI_API_KEY") {
      envEntries.set("OPENAI_BASE_URL", `${reverseBase}/t/${token}/p/${name}/v1`);
    }
  }

  let opencodeJson: string | null = null;
  let piModelsJson: string | null = null;
  let piBifrostExtension: string | null = null;
  let opencodeBifrostPlugin: string | null = null;
  if (cfg.bifrost?.secretName) {
    const bfSecret = assertEnvName(cfg.bifrost.secretName.trim());
    const bfPh = cfg.bifrost.placeholder?.trim() || placeholderFor(cfg, bfSecret);
    const providerId = cfg.bifrost.providerId?.trim() || "bifrost";
    const bfBaseUrl = `${reverseBase}/t/${token}/p/${bfSecret}/v1`;
    envEntries.set(bfSecret, bfPh);
    envEntries.set("BIFROST_BASE_URL", bfBaseUrl);
    envEntries.set("OPENCODE_CONFIG", `${dir}/opencode.json`);

    const modelList = cfg.bifrost.models ?? [];
    const ocModels: Record<string, { name: string }> = {};
    const piModels: Array<{ id: string; name: string }> = [];
    for (const id of modelList) {
      const m = id.trim();
      if (!m) continue;
      ocModels[m] = { name: m };
      piModels.push({ id: m, name: m });
    }

    opencodeJson = JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        provider: {
          [providerId]: {
            npm: "@ai-sdk/openai-compatible",
            name: "Bifrost (via Bouncer)",
            options: {
              baseURL: bfBaseUrl,
              apiKey: `{env:${bfSecret}}`,
              headers: {
                "x-bf-vk": `{env:${bfSecret}}`,
              },
            },
            ...(Object.keys(ocModels).length > 0 ? { models: ocModels } : {}),
          },
        },
      },
      null,
      2,
    );

    piModelsJson = JSON.stringify(
      {
        providers: {
          [providerId]: {
            name: "Bifrost",
            baseUrl: bfBaseUrl,
            api: "openai-completions",
            apiKey: `$${bfSecret}`,
            authHeader: true,
            headers: {
              "x-bf-vk": `$${bfSecret}`,
            },
            ...(piModels.length > 0 ? { models: piModels } : {}),
          },
        },
      },
      null,
      2,
    );

    piBifrostExtension = buildPiBifrostExtension(providerId, bfSecret);
    opencodeBifrostPlugin = buildOpencodeBifrostPlugin(providerId, bfSecret);
  }

  let gitconfig: string | null = null;
  if (ghSecret) {
    const gitReverseUrl = `${reverseBase}/t/${token}/p/${ghSecret}/`;
    const ghPh = placeholderFor(cfg, ghSecret);
    const reverseOrigin = new URL(reverseBase).origin;
    // Include ~/.gitconfig first so user.name/user.email are kept, while keeping the token strictly in tmpfs.
    // Note: gitconfig treats unquoted `;` as an inline comment, so the shell helper MUST be double-quoted.
    gitconfig = [
      "[include]",
      "\tpath = ~/.gitconfig",
      `[url "${gitReverseUrl}"]`,
      "\tinsteadOf = https://github.com/",
      `[credential "${reverseOrigin}"]`,
      `\thelper = "!f() { case $1 in get) echo username=x-access-token; echo password=\${${ghSecret}:-${ghPh}};; esac; }; f"`,
      "",
    ].join("\n");
    envEntries.set("GIT_CONFIG_GLOBAL", `${dir}/gitconfig`);
  }

  const shims: Record<string, string> = {};
  const shimList = cfg.shims ?? (proxyBase && ghSecret ? ["gh"] : []);
  if (proxyBase && shimList.length > 0) {
    const parsedProxy = new URL(proxyBase);
    const authProxyUrl = `${parsedProxy.protocol}//${encodeURIComponent(cfg.project)}:${encodeURIComponent(token)}@${parsedProxy.host}`;
    const caUrl = `${reverseBase}/t/${token}/ca.pem`;
    for (const rawTool of shimList) {
      const tool = rawTool.trim();
      if (!SAFE_TOOL_NAME.test(tool)) throw new Error(`Unsafe bouncer shim tool name: ${tool}`);
      shims[tool] = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `SHIM_DIR=${shellQuote(`${dir}/shims`)}`,
        `CA_FILE=${shellQuote(`${dir}/ca.pem`)}`,
        `CA_BUNDLE=${shellQuote(`${dir}/ca-bundle.pem`)}`,
        'CLEAN_PATH="$(printf "%s" "$PATH" | tr ":" "\\n" | grep -Fxv "$SHIM_DIR" | paste -sd: -)"',
        `REAL_BIN="$(PATH="$CLEAN_PATH" command -v ${shellQuote(tool)} || true)"`,
        `if [ -z "$REAL_BIN" ]; then echo "bouncer-shim: ${tool} not found on PATH" >&2; exit 127; fi`,
        `if [ ! -s "$CA_FILE" ]; then curl -fsSL --max-time 5 -o "$CA_FILE.tmp" ${shellQuote(caUrl)} && chmod 600 "$CA_FILE.tmp" && mv -f "$CA_FILE.tmp" "$CA_FILE"; fi`,
        'if [ ! -s "$CA_BUNDLE" ] || [ "$CA_FILE" -nt "$CA_BUNDLE" ]; then',
        '  for sys in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt; do [ -r "$sys" ] && { cat "$sys" "$CA_FILE" > "$CA_BUNDLE.tmp" && chmod 600 "$CA_BUNDLE.tmp" && mv -f "$CA_BUNDLE.tmp" "$CA_BUNDLE"; break; }; done',
        "fi",
        `export HTTPS_PROXY=${shellQuote(authProxyUrl)}`,
        `export https_proxy=${shellQuote(authProxyUrl)}`,
        `export NO_PROXY=${shellQuote(DEFAULT_NO_PROXY)}`,
        `export no_proxy=${shellQuote(DEFAULT_NO_PROXY)}`,
        'export SSL_CERT_FILE="$CA_BUNDLE" CURL_CA_BUNDLE="$CA_BUNDLE" REQUESTS_CA_BUNDLE="$CA_BUNDLE" NODE_EXTRA_CA_CERTS="$CA_FILE"',
        'exec "$REAL_BIN" "$@"',
        "",
      ].join("\n");
    }
  }

  const systemdLines: string[] = [];
  const shLines: string[] = [];
  for (const [k, v] of envEntries) {
    systemdLines.push(`${k}=${systemdQuote(v)}`);
    shLines.push(`export ${k}=${shellQuote(v)}`);
  }
  if (Object.keys(shims).length > 0) {
    shLines.push(`case ":$PATH:" in *:${shellQuote(`${dir}/shims`)}:*) ;; *) export PATH=${shellQuote(`${dir}/shims`)}:"$PATH" ;; esac`);
  }

  return {
    envSystemd: `${systemdLines.join("\n")}\n`,
    envSh: `${shLines.join("\n")}\n`,
    gitconfig,
    opencodeJson,
    piModelsJson,
    piBifrostExtension,
    opencodeBifrostPlugin,
    shims,
  };
}

function buildPiBifrostExtension(providerId: string, secretEnvName: string): string {
  return `// t3-sentinel-bouncer-bifrost (secret-free; reads BIFROST_BASE_URL and ${secretEnvName} from runtime env)
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PROVIDER_ID = ${JSON.stringify(providerId)};
const SECRET_ENV = ${JSON.stringify(secretEnvName)};
const CACHE_PATH = path.join(os.homedir(), ".cache", "pi-bifrost-models.json");

interface BifrostModelEntry {
  id: string;
  context_length?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
    input_cache_read?: string | number;
    input_cache_write?: string | number;
  };
  reasoning?: { supported_efforts?: string[]; toggle?: boolean };
  supported_parameters?: string[];
}

function perMillion(val: string | number | undefined): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1_000_000 * 1e6) / 1e6;
}

function buildThinkingLevelMap(efforts?: string[]): Record<string, string | null> | undefined {
  if (!efforts || efforts.length === 0) return undefined;
  const supported = new Set(efforts.filter((e) => e !== "none"));
  if (supported.size === 0) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    map[level] = supported.has(level) ? level : null;
  }
  return map;
}

function toPiModel(entry: BifrostModelEntry) {
  const efforts = entry.reasoning?.supported_efforts;
  const hasReasoning = Boolean(
    (efforts && efforts.some((e) => e !== "none")) ||
      entry.reasoning?.toggle ||
      entry.supported_parameters?.includes("reasoning") ||
      entry.id.startsWith("gemini/"),
  );
  const thinkingLevelMap = buildThinkingLevelMap(efforts);
  const contextWindow = Number(entry.context_length || entry.max_input_tokens || 128000);
  const maxTokens = Number(entry.max_output_tokens || 16384);
  return {
    type: "chat" as const,
    id: entry.id,
    name: entry.id,
    reasoning: hasReasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: (entry.id.startsWith("gemini/") ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    cost: {
      input: perMillion(entry.pricing?.prompt),
      output: perMillion(entry.pricing?.completion),
      cacheRead: perMillion(entry.pricing?.input_cache_read),
      cacheWrite: perMillion(entry.pricing?.input_cache_write),
    },
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128000,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 16384,
  };
}

function loadCached(): BifrostModelEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchModels(baseUrl: string, key: string, signal?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(\`\${baseUrl.replace(/\\/+$/, "")}/models\`, {
      headers: { "x-bf-vk": key, Authorization: \`Bearer \${key}\` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
    const payload = (await res.json()) as { data?: BifrostModelEntry[] };
    const entries = Array.isArray(payload?.data) ? payload.data : [];
    if (entries.length > 0) {
      try {
        fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
        fs.writeFileSync(CACHE_PATH, JSON.stringify(entries), { mode: 0o600 });
      } catch {}
      return entries.map(toPiModel);
    }
    return loadCached().map(toPiModel);
  } catch {
    return loadCached().map(toPiModel);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export default async function bifrostProviderExtension(pi: any) {
  const baseUrl = process.env.BIFROST_BASE_URL?.trim();
  const key = process.env[SECRET_ENV]?.trim();
  if (!baseUrl || !key) return;
  const models = await fetchModels(baseUrl, key);
  if (models.length === 0) return;
  const keySpec = \`$\${SECRET_ENV}\`;
  pi.registerProvider(PROVIDER_ID, {
    name: "Bifrost",
    baseUrl,
    apiKey: keySpec,
    authHeader: true,
    headers: { "x-bf-vk": keySpec },
    api: "openai-completions",
    models,
    refreshModels: async (ctx?: { signal?: AbortSignal }) => {
      const liveBase = process.env.BIFROST_BASE_URL?.trim() || baseUrl;
      const liveKey = process.env[SECRET_ENV]?.trim() || key;
      return await fetchModels(liveBase, liveKey, ctx?.signal);
    },
  });
}
`;
}

function buildOpencodeBifrostPlugin(providerId: string, secretEnvName: string): string {
  return `// t3-sentinel-bouncer-bifrost (secret-free; reads BIFROST_BASE_URL and ${secretEnvName} from runtime env)
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PROVIDER_ID = ${JSON.stringify(providerId)};
const SECRET_ENV = ${JSON.stringify(secretEnvName)};
const CACHE_PATH = path.join(os.homedir(), ".cache", "opencode-bifrost-models.json");

interface BifrostModelEntry {
  id: string;
  context_length?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
    input_cache_read?: string | number;
    input_cache_write?: string | number;
  };
  reasoning?: { supported_efforts?: string[]; toggle?: boolean };
  supported_parameters?: string[];
}

function perMillion(val: string | number | undefined): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1_000_000 * 1e6) / 1e6;
}

function loadCached(): BifrostModelEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchModels(baseUrl: string, key: string): Promise<BifrostModelEntry[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(\`\${baseUrl.replace(/\\/+$/, "")}/models\`, {
      headers: { "x-bf-vk": key, Authorization: \`Bearer \${key}\` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
    const payload = (await res.json()) as { data?: BifrostModelEntry[] };
    const entries = Array.isArray(payload?.data) ? payload.data : [];
    if (entries.length > 0) {
      try {
        fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
        fs.writeFileSync(CACHE_PATH, JSON.stringify(entries), { mode: 0o600 });
      } catch {}
      return entries;
    }
    return loadCached();
  } catch {
    return loadCached();
  } finally {
    clearTimeout(timer);
  }
}

export default {
  id: "bifrost-gateway",
  async setup(ctx: any) {
    const baseUrl = process.env.BIFROST_BASE_URL?.trim();
    const key = process.env[SECRET_ENV]?.trim();
    if (!baseUrl || !key) return;
    const entries = await fetchModels(baseUrl, key);
    if (entries.length === 0) return;

    await ctx.provider.transform((registry: any) => {
      registry.update(PROVIDER_ID, (p: any) => {
        p.activation = "enabled";
        p.name = "Bifrost";
        p.package = "@ai-sdk/openai-compatible";
        p.settings = { ...(p.settings ?? {}), baseURL: baseUrl, apiKey: key };
        p.headers = { ...(p.headers ?? {}), "x-bf-vk": key };
      });
      for (const m of entries) {
        const context = Number(m.context_length || m.max_input_tokens || 128000);
        const input = Number(m.max_input_tokens || context);
        const output = Number(m.max_output_tokens || 16384);
        const isVision = m.id.startsWith("gemini/");
        const supportsTools = !m.supported_parameters || m.supported_parameters.includes("tools");
        const efforts = (m.reasoning?.supported_efforts ?? []).filter((e) => e !== "none");
        const hasReasoning = Boolean(
          efforts.length > 0 || m.reasoning?.toggle || m.supported_parameters?.includes("reasoning") || isVision,
        );
        registry.models.update(PROVIDER_ID, m.id, (g: any) => {
          g.type = "chat";
          g.modelID = m.id;
          g.name = m.id;
          g.enabled = true;
          g.limit = {
            context: Number.isFinite(context) && context > 0 ? context : 128000,
            input: Number.isFinite(input) && input > 0 ? input : 128000,
            output: Number.isFinite(output) && output > 0 ? output : 16384,
          };
          g.capabilities = {
            ...(g.capabilities ?? {}),
            tools: supportsTools,
            temperature: true,
            input: isVision ? ["text", "image"] : ["text"],
            output: ["text"],
            reasoning: hasReasoning
              ? {
                  supported: true,
                  ...(m.reasoning?.toggle ? { toggle: true } : {}),
                  ...(efforts.length > 0 ? { effort: efforts } : {}),
                }
              : { supported: false },
          };
          g.cost = [
            {
              input: perMillion(m.pricing?.prompt),
              output: perMillion(m.pricing?.completion),
              cache: {
                read: perMillion(m.pricing?.input_cache_read),
                write: perMillion(m.pricing?.input_cache_write),
              },
            },
          ];
          if (efforts.length > 0) {
            g.variants = efforts.map((effort) => ({ id: effort, body: { reasoning_effort: effort } }));
          }
        });
      }
    });
  },
};
`;
}

/**
 * Produces a constant-output shell script that installs already-uploaded files from
 * `stagingDir` into `/dev/shm/.t3-sentinel-auth/bouncer/` (0700/0600), shreds staging copies,
 * wires `t3code.service.d/bouncer-env.conf`, and installs a non-secret `~/.bashrc` source hook.
 */
export function buildBouncerInstallScript(opts: {
  stagingDir: string;
  tmpfsDir?: string;
  hasShims: boolean;
  hasPiModels: boolean;
  hasPiBifrostExtension?: boolean;
  hasOpencodeBifrostPlugin?: boolean;
  bifrostProviderId?: string;
  bifrostSecretEnv?: string;
}): string {
  const dir = opts.tmpfsDir ?? BOUNCER_TMPFS_DIR;
  const stagingExpr = opts.stagingDir.startsWith("$HOME/")
    ? `"$HOME"/${shellQuote(opts.stagingDir.slice("$HOME/".length))}`
    : opts.stagingDir.startsWith("~/")
      ? `"$HOME"/${shellQuote(opts.stagingDir.slice(2))}`
      : shellQuote(opts.stagingDir);
  const instaboxSystemdEnv = "/dev/shm/.t3-sentinel-auth/instabox-secrets.systemd";
  const bfProviderId = opts.bifrostProviderId ?? "bifrost";
  const bfSecretEnv = opts.bifrostSecretEnv ?? "BIFROST_API_KEY";
  const lines = [
    "set -euo pipefail",
    "umask 077",
    `STAGE=${stagingExpr}`,
    `DST=${shellQuote(dir)}`,
    'mkdir -p "$(dirname "$DST")" "$DST" "$DST/shims" "$HOME/.config/systemd/user/t3code.service.d"',
    'chmod 700 "$(dirname "$DST")" "$DST" "$DST/shims"',
    'for f in env.systemd env.sh gitconfig opencode.json pi-models.json; do',
    '  if [ -f "$STAGE/$f" ]; then install -m 600 "$STAGE/$f" "$DST/$f"; fi',
    "done",
    'if [ -d "$STAGE/shims" ]; then',
    '  for s in "$STAGE/shims"/*; do',
    '    [ -f "$s" ] && install -m 755 "$s" "$DST/shims/$(basename "$s")"',
    "  done",
    "fi",
    ...(opts.hasPiBifrostExtension
      ? [
          'if [ -f "$STAGE/pi-bifrost.ts" ]; then mkdir -p "$HOME/.pi/agent/extensions" && install -m 600 "$STAGE/pi-bifrost.ts" "$HOME/.pi/agent/extensions/bifrost.ts"; fi',
        ]
      : []),
    ...(opts.hasOpencodeBifrostPlugin
      ? [
          'if [ -f "$STAGE/opencode-bifrost.ts" ]; then mkdir -p "$HOME/.config/opencode/plugins" && install -m 600 "$STAGE/opencode-bifrost.ts" "$HOME/.config/opencode/plugins/bifrost.ts"; fi',
        ]
      : []),
    'find "$STAGE" -type f -exec shred -u -- {} + 2>/dev/null || true',
    'rm -rf "$STAGE"',
    // Convert InstaBox Org Secrets (/run/instabox/secrets/env uses `export K=V`) into systemd EnvironmentFile format in tmpfs
    `if [ -r /run/instabox/secrets/env ]; then sed -E 's/^[[:space:]]*export[[:space:]]+//' /run/instabox/secrets/env > ${shellQuote(instaboxSystemdEnv)}.tmp && chmod 600 ${shellQuote(instaboxSystemdEnv)}.tmp && mv -f ${shellQuote(instaboxSystemdEnv)}.tmp ${shellQuote(instaboxSystemdEnv)}; fi`,
    'cat > "$HOME/.config/systemd/user/t3code.service.d/bouncer-env.conf" <<EOF',
    "[Service]",
    `EnvironmentFile=-${instaboxSystemdEnv}`,
    `EnvironmentFile=-${dir}/env.systemd`,
    `Environment=PATH=${opts.hasShims ? `${dir}/shims:` : ""}%h/.local/bin:%h/.bun/bin:/opt/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    "EOF",
    ...(opts.hasPiModels
      ? [
          'mkdir -p "$HOME/.pi/agent"',
          `ln -sfn ${shellQuote(`${dir}/pi-models.json`)} "$HOME/.pi/agent/models.json"`,
          // Hydrate live Bifrost model catalog into ephemeral /dev/shm opencode.json + pi-models.json (non-fatal)
          `if [ -r ${shellQuote(`${dir}/env.sh`)} ] && command -v node >/dev/null 2>&1; then`,
          `  ( . ${shellQuote(`${dir}/env.sh`)}; BIFROST_SYNC_DIR=${shellQuote(dir)} BIFROST_PROVIDER_ID=${shellQuote(bfProviderId)} BIFROST_SECRET_ENV=${shellQuote(bfSecretEnv)} node -e '
const fs = require("node:fs");
const dir = process.env.BIFROST_SYNC_DIR;
const pid = process.env.BIFROST_PROVIDER_ID || "bifrost";
const senv = process.env.BIFROST_SECRET_ENV || "BIFROST_API_KEY";
const base = (process.env.BIFROST_BASE_URL || "").replace(/\\/+$/, "");
const key = (process.env[senv] || "").trim();
if (!base || !key) process.exit(0);
const pm = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : 0; };
(async () => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(base + "/models", { headers: { Authorization: "Bearer " + key, "x-bf-vk": key }, signal: ctl.signal });
    if (!r.ok) return;
    const data = await r.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    if (!list.length) return;
    const ocModels = {};
    const piModels = [];
    for (const m of list) {
      if (!m || typeof m.id !== "string" || !m.id) continue;
      const ctx = Number(m.context_length || m.max_input_tokens || 128000) || 128000;
      const out = Number(m.max_output_tokens || 16384) || 16384;
      const efforts = Array.isArray(m.reasoning?.supported_efforts) ? m.reasoning.supported_efforts.filter((e) => e !== "none") : [];
      const reasoning = Boolean(efforts.length || m.reasoning?.toggle || m.supported_parameters?.includes("reasoning") || m.id.startsWith("gemini/"));
      const vision = m.id.startsWith("gemini/");
      const cost = { input: pm(m.pricing?.prompt), output: pm(m.pricing?.completion), cacheRead: pm(m.pricing?.input_cache_read), cacheWrite: pm(m.pricing?.input_cache_write) };
      ocModels[m.id] = { name: m.id, tool_call: true, reasoning, attachment: vision, modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] }, limit: { context: ctx, output: out }, cost: { input: cost.input, output: cost.output, cache_read: cost.cacheRead, cache_write: cost.cacheWrite } };
      const tmap = efforts.length ? Object.fromEntries(["minimal","low","medium","high","xhigh","max"].map((l) => [l, efforts.includes(l) ? l : null])) : undefined;
      piModels.push({ id: m.id, name: m.id, reasoning, ...(tmap ? { thinkingLevelMap: tmap } : {}), input: vision ? ["text", "image"] : ["text"], cost, contextWindow: ctx, maxTokens: out });
    }
    const ocPath = dir + "/opencode.json";
    if (fs.existsSync(ocPath)) {
      const oc = JSON.parse(fs.readFileSync(ocPath, "utf8"));
      if (oc?.provider?.[pid]) { oc.provider[pid].models = ocModels; fs.writeFileSync(ocPath, JSON.stringify(oc, null, 2), { mode: 0o600 }); }
    }
    const piPath = dir + "/pi-models.json";
    if (fs.existsSync(piPath)) {
      const pi = JSON.parse(fs.readFileSync(piPath, "utf8"));
      if (pi?.providers?.[pid]) { pi.providers[pid].models = piModels; fs.writeFileSync(piPath, JSON.stringify(pi, null, 2), { mode: 0o600 }); }
    }
  } catch {} finally { clearTimeout(t); }
})();
' ) || true`,
          "fi",
        ]
      : []),
    // Non-secret ~/.bashrc hook: loads ephemeral /dev/shm env only if present.
    'if [ -f "$HOME/.bashrc" ] && grep -Fq "# t3-sentinel-bouncer-env" "$HOME/.bashrc"; then :',
    'else printf "\\n# t3-sentinel-bouncer-env\\n[ -r %s ] && . %s\\n" ' +
      `${shellQuote(`${dir}/env.sh`)} ${shellQuote(`${dir}/env.sh`)} >> "$HOME/.bashrc"; fi`,
    'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
    "systemctl --user daemon-reload 2>/dev/null || true",
    "echo bouncer:installed",
  ];
  return lines.join("\n");
}

/** Cleanup script run before saving any snapshot so zero Bouncer material ever lands in an image. */
export function buildBouncerBakeCleanupScript(tmpfsDir = BOUNCER_TMPFS_DIR): string {
  return [
    `if [ -d ${shellQuote(tmpfsDir)} ]; then find ${shellQuote(tmpfsDir)} -type f -exec shred -u -- {} + 2>/dev/null || true; rm -rf ${shellQuote(tmpfsDir)}; fi`,
    'rm -f "$HOME/.config/systemd/user/t3code.service.d/bouncer-env.conf"',
    'if [ -L "$HOME/.pi/agent/models.json" ]; then target="$(readlink "$HOME/.pi/agent/models.json" || true)"; case "$target" in /dev/shm/.t3-sentinel-auth/bouncer/*) rm -f "$HOME/.pi/agent/models.json" ;; esac; fi',
    'for p in "$HOME/.pi/agent/extensions/bifrost.ts" "$HOME/.config/opencode/plugins/bifrost.ts"; do if [ -f "$p" ] && grep -Fq "t3-sentinel-bouncer-bifrost" "$p"; then rm -f "$p"; fi; done',
  ].join("\n");
}
