import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { components } from "../generated/openapi/schema.d.ts";

type LookupServiceId = components["schemas"]["LookupServiceId"];
type LookupServices = components["schemas"]["LookupServices"];
type LookupServiceChoices = components["schemas"]["LookupServiceChoices"];

/** The web services scanner.py asks for MusicBrainz IDs, in its order, by the name its --skip takes. */
const services: { id: LookupServiceId; name: string; variable?: string }[] = [
  { id: "listenbrainz", name: "ListenBrainz", variable: "LISTENBRAINZ_TOKEN" },
  { id: "musicbrainz", name: "MusicBrainz" },
  { id: "lastfm", name: "Last.fm", variable: "LASTFM_API_KEY" },
];

/**
 * The services turned off, for the whole library. Only those are kept, so a
 * service a later scanner adds is on. In secure: never served.
 */
function getFile(): string {
  return path.resolve(process.env.MUSICDB || "./public/data", "secure", "lookup-services.json");
}

function readTurnedOff(): Set<LookupServiceId> {
  try {
    const saved = JSON.parse(readFileSync(getFile(), "utf8")) as { off?: unknown };
    const off = Array.isArray(saved.off) ? saved.off : [];
    return new Set(services.map((service) => service.id).filter((id) => off.includes(id)));
  } catch {
    // none saved yet: every service is on
    return new Set();
  }
}

/** Every web service: whether it can be asked (its token or key is set) and whether it is on. */
export function getLookupServices(): LookupServices {
  const off = readTurnedOff();
  return {
    services: services.map(({ id, name, variable }) => ({
      id,
      name,
      available: !variable || Boolean(process.env[variable]?.trim()),
      enabled: !off.has(id),
    })),
  };
}

/** Turns the services named on or off; the others keep their choice. */
export function setLookupServices(choices: LookupServiceChoices): LookupServices {
  const off = readTurnedOff();
  for (const { id } of services) {
    const enabled = choices[id];
    if (enabled === true) off.delete(id);
    if (enabled === false) off.add(id);
  }
  const file = getFile();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.partial`;
  writeFileSync(partial, JSON.stringify({ off: [...off] }), "utf8");
  renameSync(partial, file);
  return getLookupServices();
}

/** The scanner's arguments that leave the services turned off out. */
export function skipArguments(): string[] {
  return [...readTurnedOff()].flatMap((id) => ["--skip", id]);
}
