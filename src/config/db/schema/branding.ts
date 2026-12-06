import { char, integer, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

// Linha única (id = 1): identidade visual usada nos cabeçalhos dos PDFs/pranchas
export const appBranding = pgTable('app_branding', {
	id: smallint('id').primaryKey().default(1),
	organizationName: text('organization_name').notNull().default('SICAM'),
	organizationSubtitle: text('organization_subtitle'),
	defaultUf: char('default_uf', { length: 2 }).notNull().default('RO'),
	logoStorageKey: text('logo_storage_key'),
	logoContentType: text('logo_content_type'),
	logoSha256: text('logo_sha256'),
	logoSizeBytes: integer('logo_size_bytes'),
	updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
	updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
