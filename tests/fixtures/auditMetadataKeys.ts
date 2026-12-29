/**
 * Reads, from the source itself, every key the application writes into audit
 * metadata. Use it where a test holds a declared list of metadata keys against
 * what the services actually write.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { REPO_ROOT, scanSource } from './sourceTree';

export interface WrittenKey {
  key: string;
  /** The file and line that writes it. */
  at: string;
}

/** Every key written into audit metadata in one source file, with its line. */
export function metadataKeys(file: string, text: string): WrittenKey[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const declared = new Map<string, ts.Node[]>();
  const roots: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declared.set(node.name.text, [...(declared.get(node.name.text) ?? []), node.initializer]);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'metadata') roots.push(node.initializer);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'audit') {
      roots.push(...node.arguments);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const keys: WrittenKey[] = [];
  const seen = new Set<ts.Node>();
  const walk = (node: ts.Node): void => {
    if (seen.has(node)) return;
    seen.add(node);
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))) {
      const key = node.name.getText(source).replace(/['"]/g, '');
      keys.push({ key, at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}` });
    }
    // A value built just above the call is followed to where it is built. In
    // `a.b` the object `a` is not, because the entry holds one field of it. The
    // name `b` still is, because a function that returns `{ b }` built it under
    // that name; a variable that only shares the name is followed too.
    const onlyReadFrom = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
    if (ts.isIdentifier(node) && !onlyReadFrom) for (const value of declared.get(node.text) ?? []) {
      if (ts.isObjectLiteralExpression(value)) walk(value);
    }
    ts.forEachChild(node, walk);
  };
  roots.forEach(walk);
  return keys;
}

/** Every key written into audit metadata anywhere in the application. */
export function writtenMetadataKeys(): WrittenKey[] {
  return scanSource('metadata', {
    roots: ['src/services', 'src/controllers', 'src/middleware', 'src/lib'], exts: ['.ts'],
  }).flatMap((file) => metadataKeys(file, readFileSync(path.join(REPO_ROOT, file), 'utf8')));
}
