import type { PersonLink, useCatalog } from '../client';
import type { MenuOption } from '../ui';

export type Catalog = ReturnType<typeof useCatalog>;

/** "Home / Apartment". */
export function folderPath(cat: Catalog, id: string): string {
  const parts: string[] = [];
  for (let f = cat.folders.get(id); f && parts.length < 16; f = f.parentId ? cat.folders.get(f.parentId) : undefined) {
    parts.unshift(f.name);
  }
  return parts.join(' / ') || 'Unknown folder';
}

/** "Ada Kaya (Buyer)". */
export function personLabel(cat: Catalog, link: PersonLink): string {
  const name = cat.people.get(link.personId)?.name ?? 'Unknown person';
  return link.role ? `${name} (${link.role})` : name;
}

export const folderOptions = (cat: Catalog): MenuOption[] =>
  [...cat.folders.values()].map((f) => ({ id: f.id, label: folderPath(cat, f.id), icon: 'folder' }));

export const categoryOptions = (cat: Catalog): MenuOption[] =>
  [...cat.categories.values()].map((c) => ({ id: c.id, label: c.name, color: c.color ?? undefined }));

export const tagOptions = (cat: Catalog): MenuOption[] => [...cat.tags.values()].map((t) => ({ id: t.id, label: t.name }));

/** People share names; the note tells them apart. */
export const personOptions = (cat: Catalog): MenuOption[] =>
  [...cat.people.values()].map((p) => ({ id: p.id, label: p.name, hint: p.note ?? undefined }));
