/**
 * Import from a Vestigo server (https://github.com/cmgfender/playtracker), a self-hosted tracker that
 * records playtime from Steam, Xbox, PlayStation, Nintendo and more. Reads its API once and hands
 * the games to the normal import, so games already in the journal are left alone.
 */
import { AppError } from "./util.ts";
import type { VestigoImport, GameCreate, PeriodInput } from "./schemas.ts";
import type { Store, Actor } from "./store.ts";

const TIMEOUT = 15_000;
const PAGE = 500;
/** Games read at the same time. */
const BATCH = 8;
const HOST_HINT = "Enter the Vestigo address, like http://192.168.1.10:7720";

const STATUS: Record<string, GameCreate["status"]> = {
  playing: "playing",
  paused: "on_hold",
  beaten: "finished",
  completed: "finished",
  dropped: "dropped",
  backlog: "want_to_play",
};

const PLATFORM: Record<string, string> = { steam: "Steam", epic: "Epic", gog: "GOG", xbox: "Xbox", psn: "PlayStation", nintendo: "Nintendo Switch", switch: "Nintendo Switch" };

type VestigoGame = {
  id: number;
  title: string;
  status: string;
  rating: number | null;
  notes: string | null;
  favorite: boolean;
  played: boolean | null;
  minutes: number;
  recent_minutes: number;
  last_played_at: number | null;
  cover_url: string | null;
};
type VestigoDay = { on: string | null; clue: { on: string; from: string } | null };
type VestigoDetail = {
  entries?: { platform: string; platform_label: string | null; ext_id: string; playtime_min: number; excluded: boolean; kind: string }[];
  dates?: Record<string, VestigoDay | undefined>;
  meta?: { igdb_id: number | null; release_date: string | number | null; genres?: string[]; developers?: string[]; publishers?: string[]; released_on?: string[] } | null;
};

function baseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new AppError(400, HOST_HINT);
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new AppError(400, HOST_HINT);
  return u.origin;
}

function client(url: string, token?: string | null) {
  const base = baseUrl(url);
  const notVestigo = () => new AppError(502, `${base} did not answer as a Vestigo server`);
  return async <T>(path: string): Promise<T> => {
    let r: Response;
    try {
      // Redirects aren't followed, so the token only ever goes to the address that was typed.
      r = await fetch(`${base}/api/v1${path}`, {
        headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch {
      throw notVestigo();
    }
    // 400, not 401: a 401 from this API means the Savepoint session itself has ended.
    if (r.status === 401 || r.status === 403) throw new AppError(400, "Vestigo refused the request. Check the API token.");
    const data = r.ok ? await r.json().catch(() => null) : null;
    if (!data || typeof data !== "object") throw notVestigo();
    return data as T;
  };
}

/** "2004", "2004-06" or "2004-06-12": Vestigo keeps dates as exact as the player knew them. */
function yearMonth(s: string | null | undefined): { year: number; month: number | null } | null {
  const m = /^(\d{4})(?:-(\d{2}))?/.exec(s ?? "");
  return m ? { year: Number(m[1]), month: m[2] ? Number(m[2]) : null } : null;
}

/** One chapter with what Vestigo knows for sure: dates the player set and hours a platform reported. */
function chapter(g: VestigoGame, d: VestigoDetail, status: GameCreate["status"]): PeriodInput | null {
  // Hours Vestigo assumes for consoles that report none are a guess, and excluded copies don't count there either.
  const entries = (d.entries ?? []).filter((e) => !e.excluded && e.kind !== "assumed");
  const minutes = entries.reduce((a, e) => a + (e.playtime_min || 0), 0);
  const start = yearMonth(d.dates?.started?.on);
  const ending = g.status === "completed" || g.status === "beaten" || g.status === "dropped" ? yearMonth(d.dates?.[g.status]?.on) : null;
  const ongoing = status === "playing";
  if (!minutes && !start && !ending) return null;
  const lastPlayed = g.last_played_at ? yearMonth(new Date(g.last_played_at).toISOString()) : null;
  let end = ongoing ? null : (ending ?? lastPlayed);
  if (start && end && (end.year < start.year || (end.year === start.year && (end.month ?? 12) < (start.month ?? 1)))) end = null;
  const platforms = [...new Set(entries.filter((e) => e.playtime_min).map((e) => e.platform_label ?? PLATFORM[e.platform]))];
  return {
    start_year: start?.year ?? null,
    start_month: start?.month ?? null,
    end_year: end?.year ?? null,
    end_month: end?.month ?? null,
    ongoing,
    platform: (platforms.length === 1 && platforms[0]) || null,
    hours: minutes ? Math.round(minutes / 6) / 10 : null,
  };
}

export function toSavepoint(g: VestigoGame, d: VestigoDetail): Partial<GameCreate> & { title: string } {
  const m = d.meta;
  const status = STATUS[g.status] ?? (g.recent_minutes ? "playing" : null);
  const release = m?.release_date ? new Date(m.release_date) : null;
  const steam = d.entries?.find((e) => e.platform === "steam" && /^\d+$/.test(e.ext_id));
  const period = chapter(g, d, status);
  return {
    title: g.title.slice(0, 300),
    status,
    rating: g.rating ? Math.max(1, Math.round(g.rating)) / 2 : null,
    favorite: Boolean(g.favorite),
    notes: g.notes?.slice(0, 20000) || null,
    platforms: (m?.released_on ?? []).slice(0, 30),
    genres: (m?.genres ?? []).slice(0, 8),
    developer: m?.developers?.[0] ?? null,
    publisher: m?.publishers?.[0] ?? null,
    release_year: release && !Number.isNaN(release.getTime()) ? release.getUTCFullYear() : null,
    release_date: release && !Number.isNaN(release.getTime()) ? release.toISOString().slice(0, 10) : null,
    // A cover the player uploaded to Vestigo has no address of its own to link to.
    cover_url: g.cover_url && /^https?:\/\//.test(g.cover_url) ? g.cover_url : null,
    igdb_id: m?.igdb_id ?? null,
    links: steam ? { steam: `https://store.steampowered.com/app/${steam.ext_id}/` } : {},
    ...(period ? { periods: [period] } : {}),
  };
}

export async function importVestigo(store: Store, { url, token }: VestigoImport, actor: Actor) {
  const get = client(url, token?.trim());
  const health = await get<{ app?: string }>("/health");
  if (health.app !== "vestigo") throw new AppError(502, `${baseUrl(url)} did not answer as a Vestigo server`);

  const games = new Map<number, VestigoGame>();
  for (let offset = 0, total = 1; offset < total; offset += PAGE) {
    const page = await get<{ total: number; items: VestigoGame[] }>(`/games?limit=${PAGE}&offset=${offset}&sort=added`);
    total = page.total ?? 0;
    for (const g of page.items ?? []) games.set(g.id, g);
  }
  // Owned but never touched isn't history. Most played first: of two copies of one game, that one is kept.
  const wanted = [...games.values()].filter((g) => STATUS[g.status] || g.played || g.minutes).sort((a, b) => b.minutes - a.minutes);

  const found: unknown[] = [];
  for (let i = 0; i < wanted.length; i += BATCH) {
    const details = await Promise.all(wanted.slice(i, i + BATCH).map((g) => get<VestigoDetail>(`/games/${g.id}`)));
    details.forEach((d, n) => found.push(toSavepoint(wanted[i + n], d)));
  }
  return store.importAll({ games: found }, "merge", actor);
}
