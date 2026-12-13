// Test-only loader: exercise TypeScript source without writing generated dist.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
const root = new URL('../../', import.meta.url).href;
export async function resolve(specifier, context, nextResolve) {
  if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:')) return nextResolve(specifier, context);
  const url = new URL(specifier, context.parentURL ?? import.meta.url);
  if (url.href.startsWith(root) && !url.pathname.includes('/node_modules/')) {
    for (const candidate of [url.href.replace('/miniclaw/dist/', '/miniclaw/src/').replace(/\.js$/, '.ts'), url.href.replace('/dist/', '/src/').replace(/\.js$/, '.ts'), url.href.replace('/dist/', '/src/')]) {
      if (candidate === url.href) continue;
      try { await fs.access(fileURLToPath(candidate)); return {url: candidate, shortCircuit: true}; } catch {}
    }
    if (url.pathname.includes('/src/') && url.pathname.endsWith('.js')) {
      const candidate = url.href.replace(/\.js$/, '.ts');
      try { await fs.access(fileURLToPath(candidate)); return {url:candidate, shortCircuit:true}; } catch {}
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith(root) && url.endsWith('.ts') && !url.includes('/node_modules/')) {
    const source = await fs.readFile(fileURLToPath(url), 'utf8');
    const result = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022}});
    return {format:'module', source:result.outputText, shortCircuit:true};
  }
  return nextLoad(url, context);
}
