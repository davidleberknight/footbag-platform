/**
 * The public address of a news item or blog post a test holds only the id of, as
 * the database records it. A test about the address itself writes it by hand.
 */
import type BetterSqlite3 from 'better-sqlite3';

export function newsItemPath(db: BetterSqlite3.Database, id: string): string {
  const row = db.prepare(`
    SELECT n.news_type, n.address_slug, m.slug AS author_slug
    FROM news_items n LEFT JOIN members m ON m.id = n.author_member_id
    WHERE n.id = ?
  `).get(id) as { news_type: string; address_slug: string; author_slug: string | null } | undefined;
  if (!row) throw new Error(`no news item ${id}`);
  return row.news_type === 'blog_post' ? `/blog/${row.author_slug}/${row.address_slug}` : `/news/${row.address_slug}`;
}
