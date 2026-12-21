// Message catalogs live under frontend/messages/ (#131). en and es must
// carry the same keys and the same placeholders, or a switch renders
// missing-message fallbacks.
import { describe, it, expect } from "vitest";
import en from "../messages/en.json";
import es from "../messages/es.json";

type Catalog = { [key: string]: string | Catalog };

function leaves(obj: Catalog, prefix = "", out = new Map<string, string>()) {
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "object") leaves(value, full, out);
    else out.set(full, value);
  }
  return out;
}

const placeholders = (value: string) =>
  [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

describe("message catalogs", () => {
  const enLeaves = leaves(en as Catalog);
  const esLeaves = leaves(es as Catalog);

  it("en and es have identical keys", () => {
    expect([...esLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
  });

  it("placeholders match across locales", () => {
    for (const [key, value] of enLeaves) {
      expect(placeholders(esLeaves.get(key) ?? ""), key).toEqual(placeholders(value));
    }
  });

  it("homepage and switcher strings are catalogued in both locales", () => {
    for (const key of [
      "home.hero.title_part1",
      "home.how_it_works.step_01_body",
      "home.cta.get_started",
      "common.skipToContent",
      "common.currentLanguage",
      "meta.title",
    ]) {
      expect(enLeaves.get(key), `en ${key}`).toBeTruthy();
      expect(esLeaves.get(key), `es ${key}`).toBeTruthy();
    }
  });
});
