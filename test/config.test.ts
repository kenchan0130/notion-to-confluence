import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigSchema, loadConfig, resolveBaseUrl, resolveConfigPaths, resolveSetting, SETTINGS } from "../src/config.js";
import type { Prompter } from "../src/util/prompt.js";

const noTty: Prompter = async () => undefined;

describe("resolveSetting", () => {
  it("trims an env value and refuses a secret with inner whitespace without echoing it", async () => {
    const prompt = async () => undefined;
    await expect(resolveSetting(SETTINGS.notionToken, { NOTION_TOKEN: " t\n" }, prompt)).resolves.toBe("t");
    const err = await resolveSetting(SETTINGS.notionToken, { NOTION_TOKEN: "Bearer t-example" }, prompt).catch((e: Error) => e);
    expect(String(err)).toMatch(/contains spaces/);
    expect(String(err)).not.toContain("t-example");
    const ctl = await resolveSetting(SETTINGS.notionToken, { NOTION_TOKEN: "\x1b[200~t-example\x1b[201~" }, prompt).catch((e: Error) => e);
    expect(String(ctl)).toMatch(/control characters/);
    const wide = await resolveSetting(SETTINGS.notionToken, { NOTION_TOKEN: "ｔ-example" }, prompt).catch((e: Error) => e);
    expect(String(wide)).toMatch(/non-ASCII/);
    expect(String(wide)).not.toContain("example");
  });

  it("uses the environment variable without prompting", async () => {
    const prompt = vi.fn<Prompter>();
    await expect(resolveSetting(SETTINGS.confluenceApiToken, { CONFLUENCE_API_TOKEN: "t" }, prompt)).resolves.toBe("t");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("prompts on the terminal when the env var is missing, hiding tokens", async () => {
    const prompt = vi.fn<Prompter>(async () => "typed");
    await expect(resolveSetting(SETTINGS.confluenceApiToken, {}, prompt)).resolves.toBe("typed");
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining("API token"), { secret: true });
  });

  it("shows typed input for non-secret values such as the email", async () => {
    const prompt = vi.fn<Prompter>(async () => "me@example.com");
    await resolveSetting(SETTINGS.confluenceEmail, {}, prompt);
    expect(prompt).toHaveBeenCalledWith(expect.any(String), { secret: false });
  });

  it("fails with the env var name when there is no terminal", async () => {
    await expect(resolveSetting(SETTINGS.notionToken, {}, noTty)).rejects.toThrow(/NOTION_TOKEN/);
  });
});

describe("resolveBaseUrl", () => {
  const cfg = { confluence: { baseUrl: "https://config.example.com/" } };
  const env = { CONFLUENCE_BASE_URL: "https://env.example.com" };

  it("prefers --base-url, then the env var, then the config file", async () => {
    await expect(resolveBaseUrl("https://flag.example.com", env, cfg, noTty)).resolves.toBe("https://flag.example.com");
    await expect(resolveBaseUrl(undefined, env, cfg, noTty)).resolves.toBe("https://env.example.com");
    await expect(resolveBaseUrl(undefined, {}, cfg, noTty)).resolves.toBe("https://config.example.com");
  });

  it("prompts for the URL with visible input and normalizes it to the origin", async () => {
    const prompt = vi.fn<Prompter>(async () => "site.example.com/wiki/");
    await expect(resolveBaseUrl(undefined, {}, undefined, prompt)).resolves.toBe("https://site.example.com");
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining("Confluence site"), { secret: false });
  });

  it("fails with guidance when there is no terminal", async () => {
    await expect(resolveBaseUrl(undefined, {}, undefined, noTty)).rejects.toThrow(/CONFLUENCE_BASE_URL/);
  });
});

describe("ConfigSchema", () => {
  it("accepts a config without root ids yet (filled by `n2c roots --write`)", async () => {
    const { ConfigSchema } = await import("../src/config.js");
    const c = ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } });
    expect(c.notion.rootIds).toEqual([]);
  });
});

describe("loadConfig", () => {
  it("reads relative paths relative to the config file", async () => {
    const root = await mkdtemp(join(tmpdir(), "n2c-config-"));
    const cwd = process.cwd();
    process.chdir(root); // away from any out/ or state of the working directory
    try {
      const dir = join(root, "spaces", "a");
      await mkdir(dir, { recursive: true });
      const file = join(dir, "n2c.config.json");
      await writeFile(
        file,
        JSON.stringify({
          notion: {},
          confluence: { spaceId: "1" },
          userMapPath: "../shared/user-map.csv",
          statePath: resolve(root, "abs", "state.json"),
          browser: { executablePath: "chrome", lightpanda: { binaryPath: "lightpanda" } },
        }),
      );
      const c = await loadConfig(file);
      expect(resolve(c.outDir)).toBe(join(dir, "out"));
      expect(resolve(c.userMapPath!)).toBe(join(root, "spaces", "shared", "user-map.csv"));
      expect(c.statePath).toBe(resolve(root, "abs", "state.json"));
      // Playwright does not search PATH: always a path. Lightpanda by bare name is a PATH lookup.
      expect(resolve(c.browser.executablePath!)).toBe(join(dir, "chrome"));
      // A bare command name stays a PATH lookup.
      expect(c.browser.lightpanda?.binaryPath).toBe("lightpanda");
    } finally {
      process.chdir(cwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops when the state is still where it was before, rather than starting afresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "n2c-config-"));
    const cwd = process.cwd();
    try {
      await mkdir(join(root, "cfg"));
      await writeFile(join(root, "cfg", "n2c.config.json"), JSON.stringify({ notion: {}, confluence: { spaceId: "1" } }));
      await writeFile(join(root, "n2c.state.json"), "{}");
      process.chdir(root);
      await expect(loadConfig(join("cfg", "n2c.config.json"))).rejects.toThrow(/statePath "n2c.state.json" is now read relative to the config file/);
      await writeFile(join(root, "cfg", "n2c.state.json"), "{}"); // moved (or a copy) next to the config
      await expect(loadConfig(join("cfg", "n2c.config.json"))).resolves.toBeDefined();
    } finally {
      process.chdir(cwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves paths as they were for a config in the working directory", () => {
    const c = resolveConfigPaths(ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" }, userMapPath: "user-map.csv" }), ".");
    expect([c.outDir, c.statePath, c.userMapPath]).toEqual(["out", "n2c.state.json", "user-map.csv"]);
  });

  it("reads linkStates relative to the config file", () => {
    const c = resolveConfigPaths(ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" }, linkStates: ["../B/n2c.state.json"] }), join("spaces", "A"));
    expect(c.linkStates).toEqual([join("spaces", "B", "n2c.state.json")]);
    expect(ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }).linkStates).toEqual([]);
  });
});
