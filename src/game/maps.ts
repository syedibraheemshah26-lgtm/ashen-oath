// Shared map catalogue — imported by the client (arena themes, menu, Game) and mirrored on the server.

export type MapId = 'courtyard' | 'shrine' | 'sunset' | 'blossom' | 'dojo';

export const MAP_IDS: MapId[] = ['courtyard', 'shrine', 'sunset', 'blossom', 'dojo'];

export const MAP_INFO: Record<MapId, { name: string; blurb: string }> = {
  courtyard: { name: 'Moonlit Courtyard', blurb: 'The old duelling ground under a falling moon. Stone, gold inlay, drifting petals.' },
  shrine: { name: 'Forest Shrine', blurb: 'Cedar stairs climb to a lantern-lit shrine at the edge of the arena.' },
  sunset: { name: 'Sunset Shore', blurb: 'A wooden pier, black rocks and a low sun sinking into the sea.' },
  blossom: { name: 'Blossom Field', blurb: 'A grassy training field ringed by cherry trees, petals on the wind.' },
  dojo: { name: 'Lantern Dojo', blurb: 'An octagonal hall of paper walls, timber beams and hanging lanterns.' },
};

export function normalizeMap(v: unknown): MapId {
  return typeof v === 'string' && (MAP_IDS as string[]).includes(v) ? (v as MapId) : 'courtyard';
}

export function mapName(v: unknown): string {
  return MAP_INFO[normalizeMap(v)].name;
}
