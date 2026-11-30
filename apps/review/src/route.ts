export type Route = Readonly<{ slug: string; version?: number; edit: boolean }> | null

export function parseHash(hash: string): Route {
  const match = /^#\/p\/([^/?]+)(\/edit)?(?:\?(.*))?$/.exec(hash)
  if (!match) return null
  const version = Number(new URLSearchParams(match[3]).get('v'))
  return { slug: decodeURIComponent(match[1]!), version: Number.isInteger(version) && version > 0 ? version : undefined, edit: match[2] !== undefined }
}

export function setVersionInHash(slug: string, version: number): void {
  location.hash = `#/p/${encodeURIComponent(slug)}?v=${version}`
}

export function editHref(slug: string, version?: number): string {
  return `#/p/${encodeURIComponent(slug)}/edit${version === undefined ? '' : `?v=${version}`}`
}
