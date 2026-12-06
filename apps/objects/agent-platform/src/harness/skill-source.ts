import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

const SkillFrontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
});

export interface SkillIndexEntry {
  name: string;
  description: string;
  skillFilePath: string;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseSkillFrontmatter(markdown: string): {
  name: string;
  description: string;
  body: string;
} {
  const match = FRONTMATTER_REGEX.exec(markdown);
  if (!match) {
    throw new Error('SKILL.md missing YAML frontmatter delimited by ---');
  }
  const parsed = SkillFrontmatterSchema.parse(YAML.parse(match[1] ?? ''));
  return {
    name: parsed.name,
    description: parsed.description,
    body: (match[2] ?? '').trim(),
  };
}

/**
 * Lazy directory skill loader matching progressive disclosure:
 * only frontmatter (`name`, `description`) is indexed upfront (~1-2 KB total);
 * full `SKILL.md` bodies are read on demand when an agent invokes `loadSkillBody(name)`.
 */
export class LocalDirLazySkillSource {
  private readonly skillsDir: string;
  private indexCache: Map<string, SkillIndexEntry> | null = null;

  constructor(skillsDir: string) {
    this.skillsDir = skillsDir;
  }

  async listSkills(): Promise<SkillIndexEntry[]> {
    const index = await this.ensureIndex();
    return [...index.values()];
  }

  async loadSkillBody(name: string): Promise<string> {
    const index = await this.ensureIndex();
    const entry = index.get(name);
    if (!entry) {
      throw new Error(`Unknown skill "${name}" in ${this.skillsDir}`);
    }
    const raw = await fs.readFile(entry.skillFilePath, 'utf8');
    return parseSkillFrontmatter(raw).body;
  }

  async formatIndexPrompt(): Promise<string> {
    const skills = await this.listSkills();
    return skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
  }

  private async ensureIndex(): Promise<Map<string, SkillIndexEntry>> {
    if (this.indexCache) {
      return this.indexCache;
    }

    const index = new Map<string, SkillIndexEntry>();
    const entries = await fs.readdir(this.skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFilePath = path.join(this.skillsDir, entry.name, 'SKILL.md');
      try {
        const raw = await fs.readFile(skillFilePath, 'utf8');
        const meta = parseSkillFrontmatter(raw);
        index.set(meta.name, {
          name: meta.name,
          description: meta.description,
          skillFilePath,
        });
      } catch {
        // Ignore subdirectories without valid SKILL.md frontmatter
      }
    }

    this.indexCache = index;
    return index;
  }
}
