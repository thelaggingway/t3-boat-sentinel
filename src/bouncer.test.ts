import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBouncerBootstrapFiles,
  buildBouncerInstallScript,
  ensureBouncerControlKeyFile,
  generateBouncerControlKeypair,
  loadEd25519PrivateKey,
  mintBouncerToken,
  verifyBouncerToken,
  type BouncerConfig,
} from "./bouncer.ts";
import { redactForLog } from "./hub-wake.ts";

describe("bouncer delegated Ed25519 signer", () => {
  test("mints and verifies gwt1 tokens with project and maxTTL enforcement", () => {
    const kp = generateBouncerControlKeypair();
    const priv = loadEd25519PrivateKey(kp.privateSeedBase64);
    const { token, claims } = mintBouncerToken(priv, {
      project: "instabox-t3",
      box: "m_123-g1",
      ttlSecs: 3600,
      nowSecs: 1_700_000_000,
    });

    expect(token.startsWith("gwt1.")).toBe(true);
    expect(token.includes(":")).toBe(false);
    expect(claims.p).toBe("instabox-t3");
    expect(claims.b).toBe("m_123-g1");

    const verified = verifyBouncerToken(token, kp.publicKeyBase64, {
      project: "instabox-t3",
      maxTtlSecs: 7200,
      nowSecs: 1_700_000_100,
    });
    expect(verified).toEqual(claims);

    expect(() =>
      verifyBouncerToken(token, kp.publicKeyBase64, {
        project: "other-project",
        nowSecs: 1_700_000_100,
      }),
    ).toThrow(/project mismatch/);

    expect(() =>
      verifyBouncerToken(token, kp.publicKeyBase64, {
        project: "instabox-t3",
        maxTtlSecs: 1800,
        nowSecs: 1_700_000_100,
      }),
    ).toThrow(/maxTtlSecs/);

    expect(() =>
      verifyBouncerToken(token, kp.publicKeyBase64, {
        project: "instabox-t3",
        nowSecs: 1_700_005_000,
      }),
    ).toThrow(/expired/);
  });

  test("ensureBouncerControlKeyFile writes 0600 key once and reuses it idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3s-bouncer-key-"));
    try {
      const keyPath = join(dir, "control.key");
      const first = ensureBouncerControlKeyFile(keyPath);
      expect(first.created).toBe(true);
      expect(Buffer.from(first.publicKeyBase64, "base64").length).toBe(32);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);

      const second = ensureBouncerControlKeyFile(keyPath);
      expect(second.created).toBe(false);
      expect(second.publicKeyBase64).toBe(first.publicKeyBase64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bouncer ephemeral /dev/shm bootstrap", () => {
  const baseCfg: BouncerConfig = {
    enabled: true,
    project: "instabox-t3",
    controlKeyFile: "/tmp/unused.key",
    reverseUrl: "https://bouncer.laggingway.com",
    proxyUrl: "https://proxy.laggingway.com:8443",
    githubSecretName: "GH_TOKEN",
    bifrost: {
      secretName: "BIFROST_API_KEY",
      models: ["zai/glm-5.4", "deepseek/v4"],
    },
  };

  test("generates systemd-compatible env, tmpfs gitconfig, scoped gh shim, and Bifrost Pi/OpenCode configs", () => {
    const files = buildBouncerBootstrapFiles(baseCfg, "gwt1.payload.sig");

    // Systemd EnvironmentFile has NO `export` and NO global HTTPS_PROXY
    expect(files.envSystemd).not.toContain("export ");
    expect(files.envSystemd).not.toContain("HTTPS_PROXY");
    expect(files.envSystemd).not.toContain("NODE_USE_ENV_PROXY");
    expect(files.envSystemd).toContain('GH_TOKEN="gw_ph_GH_TOKEN"');
    expect(files.envSystemd).toContain('GIT_CONFIG_GLOBAL="/dev/shm/.t3-sentinel-auth/bouncer/gitconfig"');
    expect(files.envSystemd).toContain('OPENCODE_CONFIG="/dev/shm/.t3-sentinel-auth/bouncer/opencode.json"');

    // Ephemeral gitconfig preserves ~/.gitconfig via include, rewrites github.com in tmpfs only,
    // and double-quotes the shell credential helper so git does not treat `;` as a comment.
    expect(files.gitconfig).toContain("path = ~/.gitconfig");
    expect(files.gitconfig).toContain("https://bouncer.laggingway.com/t/gwt1.payload.sig/p/GH_TOKEN/");
    expect(files.gitconfig).toContain('[credential "https://bouncer.laggingway.com"]');
    expect(files.gitconfig).toContain('helper = "!f() { case $1 in get)');
    const tmpDir = mkdtempSync(join(tmpdir(), "t3s-bouncer-git-"));
    try {
      const cfgFile = join(tmpDir, "gitconfig");
      writeFileSync(cfgFile, files.gitconfig!, { mode: 0o600 });
      const res = Bun.spawnSync(["git", "credential", "fill"], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: cfgFile, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
        stdin: Buffer.from("protocol=https\nhost=bouncer.laggingway.com\npath=t/gwt1.payload.sig/p/GH_TOKEN/owner/repo.git\n\n"),
      });
      expect(res.exitCode).toBe(0);
      const out = res.stdout.toString();
      expect(out).toContain("username=x-access-token");
      expect(out).toContain("password=gw_ph_GH_TOKEN");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // OpenCode and Pi reference placeholders + Bifrost reverse URL + x-bf-vk header
    expect(files.opencodeJson).toContain("{env:BIFROST_API_KEY}");
    expect(files.opencodeJson).toContain('"x-bf-vk": "{env:BIFROST_API_KEY}"');
    expect(files.opencodeJson).toContain("https://bouncer.laggingway.com/t/gwt1.payload.sig/p/BIFROST_API_KEY/v1");
    expect(files.piModelsJson).toContain("$BIFROST_API_KEY");
    expect(files.piModelsJson).toContain('"authHeader": true');
    expect(files.piModelsJson).toContain('"x-bf-vk": "$BIFROST_API_KEY"');
    expect(files.piModelsJson).toContain("zai/glm-5.4");

    // Dynamic Pi & OpenCode Bifrost plugins are secret-free (no embedded gwt1 token) and use runtime env
    expect(files.piBifrostExtension).toContain("process.env.BIFROST_BASE_URL");
    expect(files.piBifrostExtension).toContain('"x-bf-vk"');
    expect(files.piBifrostExtension).not.toContain("gwt1.");
    expect(files.opencodeBifrostPlugin).toContain("process.env.BIFROST_BASE_URL");
    expect(files.opencodeBifrostPlugin).toContain('"x-bf-vk"');
    expect(files.opencodeBifrostPlugin).not.toContain("gwt1.");

    // Scoped gh shim wraps only gh
    expect(Object.keys(files.shims)).toEqual(["gh"]);
    expect(files.shims.gh).toContain("https://instabox-t3:gwt1.payload.sig@proxy.laggingway.com:8443");

    const install = buildBouncerInstallScript({
      stagingDir: "$HOME/.t3-sentinel/bouncer-stage-1",
      hasShims: true,
      hasPiModels: true,
      hasPiBifrostExtension: true,
      hasOpencodeBifrostPlugin: true,
    });
    expect(install).toContain('STAGE="$HOME"');
    expect(install).not.toContain("STAGE='$HOME/");
    expect(install).toContain("EnvironmentFile=-/dev/shm/.t3-sentinel-auth/instabox-secrets.systemd");
    expect(install).toContain("EnvironmentFile=-/dev/shm/.t3-sentinel-auth/bouncer/env.systemd");
    expect(install).toContain("%h/.local/bin:%h/.bun/bin:/opt/npm/bin");
    expect(install).toContain("$HOME/.pi/agent/extensions/bifrost.ts");
    expect(install).toContain("$HOME/.config/opencode/plugins/bifrost.ts");
    expect(install).not.toContain("git config --global");
  });

  test("refuses routing CLAUDE_CODE_OAUTH_TOKEN through Bouncer reverse mode", () => {
    expect(() =>
      buildBouncerBootstrapFiles({ ...baseCfg, reverseSecrets: ["CLAUDE_CODE_OAUTH_TOKEN"] }, "gwt1.a.b"),
    ).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
  });

  test("redactForLog scrubs gwt1 tokens and /t/<token>/ paths", () => {
    const line = redactForLog(
      new Error("fatal: unable to access 'https://bouncer.laggingway.com/t/gwt1.abc123.def456/p/GH_TOKEN/org/repo.git' token=gwt1.abc123.def456"),
    );
    expect(line).not.toContain("gwt1.abc123.def456");
    expect(line).not.toContain("/t/gwt1");
  });
});
