/**
 * Import approved tributes from the Google Form compilation Word document.
 *
 * Usage:
 *   pnpm exec tsx scripts/import-tributes-docx.ts "/path/to/Compilation of Tributes_Grandma Ibrahim.docx"
 *   pnpm exec tsx scripts/import-tributes-docx.ts --dry-run "/path/to/file.docx"
 *
 * Text from the document is stored verbatim (no HTML sanitisation). Relationship labels
 * from the header parentheses are kept in `customRelationship`; `relationshipCategory` is
 * mapped only for site grouping.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { connectDb, disconnectDb } from '../src/db/connection.js';
import { Tribute } from '../src/models/index.js';
import { createLogger } from '../src/utils/logger.js';

type ParsedEntry = {
  fullName: string;
  customRelationship: string;
  relationshipCategory: string;
  tributeText: string;
};

function decodeXmlText(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractParagraphs(docxPath: string): string[] {
  const xml = execFileSync('unzip', ['-p', docxPath, 'word/document.xml'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const paragraphs: string[] = [];
  const paraBlocks = xml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) ?? [];
  for (const block of paraBlocks) {
    const texts = [...block.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => decodeXmlText(m[1]));
    paragraphs.push(texts.join(''));
  }
  return paragraphs;
}

function parseHeader(header: string): { fullName: string; relationshipRaw: string } {
  const trimmed = header.trim();
  const lastOpen = trimmed.lastIndexOf('(');
  if (lastOpen <= 0 || !trimmed.endsWith(')')) {
    return { fullName: trimmed, relationshipRaw: 'Other' };
  }
  return {
    fullName: trimmed.slice(0, lastOpen).trim(),
    relationshipRaw: trimmed.slice(lastOpen + 1, -1).trim(),
  };
}

function mapRelationshipCategory(relationshipRaw: string): string {
  const r = relationshipRaw.toUpperCase().replace(/\s+/g, ' ').trim();
  if (r.includes('IN-LAW') && r.includes('GRAND')) return 'other_family';
  if (r.includes('GRAND') && (r.includes('SON') || r.includes('DAUGHTER'))) return 'grandchildren';
  if (r === 'SON' || r === 'DAUGHTER') return 'children';
  if (r.includes('SON-IN-LAW') || r.includes('DAUGHTER-IN-LAW') || r === 'IN-LAW') return 'other_family';
  if (r.includes('SISTER') || r.includes('BROTHER')) return 'siblings';
  if (r.includes('FRIEND')) return 'friends';
  if (r.includes('NEIGHBOUR') || r.includes('NEIGHBOR')) return 'neighbors';
  if (r.includes('PASTOR') || r.includes('COMMUNITY') || r.includes('GOFAMINT')) return 'community';
  if (r.includes('ILE AMOSUN') || r.includes('FAMILY')) return 'other_family';
  return 'other';
}

function parseCompilation(paragraphs: string[]): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  let i = 0;
  // Skip document title (e.g. "TRIBUTES TO MRS SARAH ABEKE IBRAHIM")
  while (i < paragraphs.length && !paragraphs[i]?.trim()) i++;
  if (i < paragraphs.length && /^TRIBUTES TO/i.test(paragraphs[i]!.trim())) i++;

  while (i < paragraphs.length) {
    while (i < paragraphs.length && !paragraphs[i]?.trim()) i++;
    if (i >= paragraphs.length) break;

    const header = paragraphs[i]!.trim();
    i++;
    const body = i < paragraphs.length ? paragraphs[i]! : '';
    i++;

    const { fullName, relationshipRaw } = parseHeader(header);
    if (!fullName || !body.trim()) continue;

    entries.push({
      fullName,
      customRelationship: relationshipRaw,
      relationshipCategory: mapRelationshipCategory(relationshipRaw),
      tributeText: body,
    });
  }
  return entries;
}

function submissionIdFor(entry: ParsedEntry): string {
  const digest = createHash('sha256')
    .update(entry.fullName)
    .update('\0')
    .update(entry.tributeText)
    .digest('hex')
    .slice(0, 32);
  return `docx-import-${digest}`;
}

function parseArgs(argv: string[]): { docxPath: string; dryRun: boolean } {
  const dryRun = argv.includes('--dry-run');
  const paths = argv.filter((a) => a !== '--dry-run');
  if (paths.length === 0) {
    throw new Error('Usage: pnpm import-tributes-docx -- [--dry-run] <path-to.docx>');
  }
  const docxPath = resolve(paths[0]!);
  if (!existsSync(docxPath)) throw new Error(`File not found: ${docxPath}`);
  return { docxPath, dryRun };
}

async function main() {
  const { docxPath, dryRun } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const logger = createLogger({ ...config, logLevel: 'info' });
  if (!config.mongodbUri) throw new Error('MONGODB_URI is required');

  const paragraphs = extractParagraphs(docxPath);
  const entries = parseCompilation(paragraphs);
  if (entries.length === 0) throw new Error('No tributes parsed from document');

  logger.info({ docxPath, count: entries.length, dryRun }, 'Parsed tributes from DOCX');

  const invalid = entries.filter(
    (e) =>
      e.fullName.length > 120 ||
      e.customRelationship.length > 100 ||
      e.tributeText.length < 20 ||
      e.tributeText.length > 5000,
  );
  if (invalid.length > 0) {
    for (const e of invalid) {
      logger.error(
        {
          fullName: e.fullName,
          nameLen: e.fullName.length,
          relLen: e.customRelationship.length,
          textLen: e.tributeText.length,
        },
        'Entry exceeds schema limits',
      );
    }
    throw new Error(`${invalid.length} tribute(s) cannot be imported without truncating text`);
  }

  if (dryRun) {
    for (const [idx, e] of entries.entries()) {
      logger.info(
        {
          idx: idx + 1,
          fullName: e.fullName,
          customRelationship: e.customRelationship,
          relationshipCategory: e.relationshipCategory,
          textLen: e.tributeText.length,
        },
        'Would import',
      );
    }
    return;
  }

  await connectDb(config, logger);

  const now = new Date();
  let inserted = 0;
  let skipped = 0;
  const categoryOrder = new Map<string, number>();

  for (const entry of entries) {
    const submissionId = submissionIdFor(entry);
    const existing = await Tribute.findOne({ submissionId }).select('_id').lean();
    if (existing) {
      skipped++;
      continue;
    }

    const order = categoryOrder.get(entry.relationshipCategory) ?? 0;
    categoryOrder.set(entry.relationshipCategory, order + 1);

    await Tribute.create({
      submissionId,
      fullName: entry.fullName,
      email: `import-${submissionId.slice(-12)}@tributes.invalid`,
      relationshipCategory: entry.relationshipCategory,
      customRelationship: entry.customRelationship,
      tributeText: entry.tributeText,
      photoDisplayPermission: false,
      acknowledgment: true,
      status: 'approved',
      displayOrder: order,
      approvedAt: now,
      publishedAt: now,
    });
    inserted++;
  }

  logger.info({ inserted, skipped, total: entries.length }, 'DOCX tribute import complete');
  await disconnectDb();
}

main().catch(async (err) => {
  console.error('Import failed:', err instanceof Error ? err.message : err);
  await disconnectDb().catch(() => undefined);
  process.exit(1);
});