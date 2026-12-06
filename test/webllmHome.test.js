import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { setupHome, homeDir, FOLDERS } = require('../desktop/webllmHome.js');
const SHIPPED = path.join(__dirname, '..', 'webllm-home');

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-home-'));

describe('~/.WebLLM', () => {
  it('ships only folders at the top: skills, examples and preferences', () => {
    const top = fs.readdirSync(SHIPPED, { withFileTypes: true });
    expect(top.every((e) => e.isDirectory())).toBe(true);
    expect(top.map((e) => e.name).sort()).toEqual(['examples', 'preferences', 'skills']);
  });

  it('ships each skill with its SKILL.md and its license', () => {
    const skills = fs.readdirSync(path.join(SHIPPED, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    expect(skills.sort()).toEqual(['docx', 'frontend-design', 'mcp-builder', 'pdf', 'pptx', 'skill-creator', 'webapp-testing', 'xlsx']);
    for (const skill of skills) {
      const dir = path.join(SHIPPED, 'skills', skill);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toMatch(/^---\s*\nname:/);
      expect(fs.readFileSync(path.join(dir, 'LICENSE.txt'), 'utf8')).toContain('Apache License');
    }
    expect(fs.readFileSync(path.join(SHIPPED, 'skills', 'README.md'), 'utf8')).toContain('https://github.com/anthropics/skills');
  });

  it('is made in the home folder with its folders and the shipped files', () => {
    const home = tempHome();
    const { dir, copied } = setupHome({ source: SHIPPED, home });
    expect(dir).toBe(path.join(home, '.WebLLM'));
    expect(homeDir(home)).toBe(dir);
    const top = fs.readdirSync(dir, { withFileTypes: true });
    expect(top.every((e) => e.isDirectory())).toBe(true);
    expect(top.map((e) => e.name).sort()).toEqual([...FOLDERS].sort());
    expect(fs.existsSync(path.join(dir, 'skills', 'docx', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'preferences', 'preferences.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'examples', 'project-template', 'STATUS.md'))).toBe(true);
    expect(copied.length).toBeGreaterThan(50);
  });

  it('adds what is missing on the next start and never overwrites your files', () => {
    const home = tempHome();
    const { dir } = setupHome({ source: SHIPPED, home });
    const prefs = path.join(dir, 'preferences', 'preferences.md');
    fs.writeFileSync(prefs, 'Answer in French.');
    fs.rmSync(path.join(dir, 'skills', 'pdf'), { recursive: true });
    const again = setupHome({ source: SHIPPED, home });
    expect(fs.readFileSync(prefs, 'utf8')).toBe('Answer in French.');
    expect(fs.existsSync(path.join(dir, 'skills', 'pdf', 'SKILL.md'))).toBe(true);
    expect(again.copied.every((f) => f.includes(path.join('skills', 'pdf')))).toBe(true);
  });

  it('still makes its folders when the shipped files are missing', () => {
    const home = tempHome();
    const { dir } = setupHome({ source: path.join(home, 'nowhere'), home });
    expect(fs.readdirSync(dir).sort()).toEqual([...FOLDERS].sort());
  });
});
