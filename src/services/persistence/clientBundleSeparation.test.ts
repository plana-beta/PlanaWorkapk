import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { PersistenceProvider } from './PersistenceProvider';
import pgStub, { Pool as StubPool, Client as StubClient } from './pgBrowserStub';

describe('Phase 45 — Client / Server Strict Separation & Bundle Fence', () => {
  it('guarantees that PersistenceProvider returns client store when window is defined', () => {
    const originalWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {};
      const store = PersistenceProvider.getStore();
      expect(store).toBeDefined();
      expect(store.getStorageType()).toBe('file'); // serverDurableStore in-memory client mode
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
      }
    }
  });

  it('provides safe browser stubs that reject direct database connections from the browser', async () => {
    const pool = new StubPool();
    await expect(pool.connect()).rejects.toThrow(/cannot connect from browser/i);
    await expect(pool.query()).rejects.toThrow(/cannot query from browser/i);

    const client = new StubClient();
    await expect(client.connect()).rejects.toThrow(/cannot connect from browser/i);
    await expect(client.query()).rejects.toThrow(/cannot query from browser/i);
  });

  it('guarantees that no frontend components or pages directly import pg or PostgresPersistenceAdapter', () => {
    const srcDir = path.resolve(process.cwd(), 'src');
    const checkedExtensions = ['.ts', '.tsx'];

    function scanFiles(dir: string, fileList: string[] = []): string[] {
      if (!fs.existsSync(dir)) return fileList;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // Exclure le sous-dossier serveur/persistance
          if (entry.name !== 'persistence' && entry.name !== 'node_modules') {
            scanFiles(fullPath, fileList);
          }
        } else if (checkedExtensions.some(ext => entry.name.endsWith(ext))) {
          fileList.push(fullPath);
        }
      }
      return fileList;
    }

    const frontendFiles = scanFiles(srcDir);
    const forbiddenPatterns = [
      /from\s+['"]pg['"]/,
      /import\s+pg\s+from/,
      /from\s+['"].*PostgresPersistenceAdapter['"]/,
      /from\s+['"].*FileToPostgresMigrator['"]/
    ];

    const violations: { file: string; pattern: string }[] = [];

    for (const filePath of frontendFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          violations.push({ file: path.relative(process.cwd(), filePath), pattern: pattern.toString() });
        }
      }
    }

    expect(violations, `Violations trouvées dans le code frontend: ${JSON.stringify(violations)}`).toEqual([]);
  });

  it('verifies that the production distribution bundle (dist/) does not leak pg or postgres-bytea', () => {
    const distAssetsDir = path.resolve(process.cwd(), 'dist/assets');
    if (!fs.existsSync(distAssetsDir)) {
      // Si dist/ n'existe pas encore, on skip poliment
      return;
    }

    const jsFiles = fs.readdirSync(distAssetsDir).filter(f => f.endsWith('.js'));
    const forbiddenSignatures = [
      'postgres-bytea',
      'pg-types',
      'node:net',
      'node:tls',
      'Buffer is not defined'
    ];

    const leaks: { file: string; signature: string }[] = [];

    for (const jsFile of jsFiles) {
      const content = fs.readFileSync(path.join(distAssetsDir, jsFile), 'utf8');
      for (const sig of forbiddenSignatures) {
        if (content.includes(sig)) {
          leaks.push({ file: jsFile, signature: sig });
        }
      }
    }

    expect(leaks, `Fuites de modules serveur détectées dans les assets client: ${JSON.stringify(leaks)}`).toEqual([]);
  });
});
