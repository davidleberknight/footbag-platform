/**
 * Which code a user story reaches, worked out from the source alone.
 *
 * A plain import graph is no use here: one controller serves many stories and every service
 * imports the database layer, so following whole files reaches most of the application from
 * any page. This follows names instead. It starts at a story's route handlers, middleware or
 * scheduled job, and from each function reads only the functions, constants and prepared
 * statements that function names, the pages it renders, and the partials and client scripts
 * those pages use.
 *
 * It cannot follow a value: a function passed in and called under another name, or a page
 * chosen by a computed name. Those are added by hand to a run, never guessed here.
 */
import ts from 'typescript';

export interface Member { file: string; name: string; start: number; end: number; refs: string[] }
export interface Trace { members: Member[]; files: string[] }

interface FileInfo {
  imports: Map<string, { file: string; name: string }>;
  reexports: Map<string, { file: string; name: string }>;
  stars: string[];
  /** Top-level names, and `object.property` for each property of an exported object. */
  nodes: Map<string, { node: ts.Node; owner: string | null }>;
  props: Map<string, string[]>;
  /** A constant holding `new X(...)`, by the class it is made from. */
  instances: Map<string, string>;
  source: ts.SourceFile;
}

const keyOf = (file: string, name: string): string => `${file}#${name}`;

function unwrap(node: ts.Expression | undefined): ts.Expression | undefined {
  let n = node;
  while (n && (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n))) n = n.expression;
  if (n && ts.isCallExpression(n) && n.expression.getText() === 'Object.freeze') return unwrap(n.arguments[0]);
  return n;
}

const propName = (p: ts.ObjectLiteralElementLike | ts.ClassElement): string | null =>
  (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null);

export class CodeGraph {
  private readonly infos = new Map<string, FileInfo>();

  private readonly memo = new Map<string, Member>();

  /** `read` returns a repository file's text; `files` is every file of the application. */
  constructor(private readonly files: Set<string>, private readonly read: (file: string) => string) {}

  private resolveModule(from: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const parts = from.split('/').slice(0, -1);
    for (const s of spec.split('/')) {
      if (s === '..') parts.pop();
      else if (s !== '.') parts.push(s);
    }
    const base = parts.join('/');
    return [`${base}.ts`, `${base}/index.ts`, base].find((f) => this.files.has(f)) ?? null;
  }

  private info(file: string): FileInfo {
    const known = this.infos.get(file);
    if (known) return known;
    const source = ts.createSourceFile(file, this.read(file), ts.ScriptTarget.ES2022, true);
    const out: FileInfo = { imports: new Map(), reexports: new Map(), stars: [], nodes: new Map(), props: new Map(), instances: new Map(), source };
    this.infos.set(file, out);
    for (const st of source.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = this.resolveModule(file, st.moduleSpecifier.text);
        const c = st.importClause;
        if (!target || !c || c.isTypeOnly) continue;
        if (c.name) out.imports.set(c.name.text, { file: target, name: 'default' });
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) out.imports.set(c.namedBindings.name.text, { file: target, name: '*' });
        if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const e of c.namedBindings.elements) {
            if (!e.isTypeOnly) out.imports.set(e.name.text, { file: target, name: (e.propertyName ?? e.name).text });
          }
        }
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = this.resolveModule(file, st.moduleSpecifier.text);
        if (!target || st.isTypeOnly) continue;
        if (!st.exportClause) out.stars.push(target);
        else if (ts.isNamedExports(st.exportClause)) {
          for (const e of st.exportClause.elements) out.reexports.set(e.name.text, { file: target, name: (e.propertyName ?? e.name).text });
        }
      } else if (ts.isFunctionDeclaration(st) && st.name) {
        out.nodes.set(st.name.text, { node: st, owner: null });
      } else if (ts.isClassDeclaration(st) && st.name) {
        const cls = st.name.text;
        out.nodes.set(cls, { node: st, owner: null });
        const props: string[] = [];
        for (const m of st.members) {
          const pn = ts.isConstructorDeclaration(m) ? 'constructor' : propName(m);
          if (!pn) continue;
          props.push(pn);
          out.nodes.set(`${cls}.${pn}`, { node: m, owner: cls });
        }
        if (props.length) out.props.set(cls, props);
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          const name = d.name.text;
          // The whole statement, so a lone declaration keeps the comment above it.
          out.nodes.set(name, { node: st.declarationList.declarations.length === 1 ? st : d, owner: null });
          const init = unwrap(d.initializer);
          if (init && ts.isNewExpression(init) && ts.isIdentifier(init.expression)) out.instances.set(name, init.expression.text);
          if (!init || !ts.isObjectLiteralExpression(init)) continue;
          const props: string[] = [];
          for (const p of init.properties) {
            const pn = propName(p);
            if (!pn) continue;
            props.push(pn);
            out.nodes.set(`${name}.${pn}`, { node: p, owner: name });
          }
          if (props.length === init.properties.length && props.length) out.props.set(name, props);
        }
      }
    }
    return out;
  }

  /** Where a name used in a file is declared: `file#name`, or nothing for a library's. */
  private declared(file: string, name: string, seen = new Set<string>()): { file: string; name: string } | null {
    if (seen.has(keyOf(file, name))) return null;
    seen.add(keyOf(file, name));
    const info = this.info(file);
    if (info.nodes.has(name)) return { file, name };
    const via = info.imports.get(name) ?? info.reexports.get(name);
    if (via) return via.name === '*' ? via : this.declared(via.file, via.name, seen);
    for (const s of info.stars) {
      const hit = this.declared(s, name, seen);
      if (hit) return hit;
    }
    return null;
  }

  /** The keys a use of `name`, or of `name.prop`, reaches. */
  private target(file: string, name: string, prop: string | null): string[] {
    const d = this.declared(file, name);
    if (!d) return [];
    if (d.name === '*') return prop ? this.target(d.file, prop, null) : [];
    const info = this.info(d.file);
    if (prop && info.nodes.has(`${d.name}.${prop}`)) return [keyOf(d.file, `${d.name}.${prop}`)];
    // A method called on an instance reaches that method and the constructor, not the class.
    const cls = prop && info.instances.has(d.name) ? this.declared(d.file, info.instances.get(d.name)!) : null;
    if (cls && this.info(cls.file).nodes.has(`${cls.name}.${prop}`)) {
      return [`${cls.name}.${prop}`, `${cls.name}.constructor`].filter((n) => this.info(cls.file).nodes.has(n)).map((n) => keyOf(cls.file, n));
    }
    // An object used whole, as a value, may have any of its properties called.
    const props = info.props.get(d.name);
    return props ? props.map((p) => keyOf(d.file, `${d.name}.${p}`)) : [keyOf(d.file, d.name)];
  }

  private view(text: string): string | null {
    const f = `src/views/${text}.hbs`;
    return /^[\w./-]+$/.test(text) && this.files.has(f) ? f : null;
  }

  member(key: string): Member | null {
    const known = this.memo.get(key);
    if (known) return known;
    // The first `#` only: a property's own name may hold one.
    const file = key.slice(0, key.indexOf('#'));
    const name = key.slice(file.length + 1);
    if (file.endsWith('.sql')) return this.rules(file).find((r) => r.name === name) ?? null;
    if (!file.endsWith('.ts')) return this.asset(key, file);
    const info = this.info(file);
    const entry = info.nodes.get(name);
    if (!entry) return null;
    const refs = new Set<string>();
    const add = (keys: string[]): void => keys.forEach((k) => k !== key && refs.add(k));
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
        const v = this.view(n.text);
        if (v) refs.add(`${v}#`);
        return;
      }
      if (ts.isPropertyAccessExpression(n)) {
        if (n.expression.kind === ts.SyntaxKind.ThisKeyword && entry.owner) add(this.target(file, entry.owner, n.name.text));
        else if (ts.isIdentifier(n.expression)) add(this.target(file, n.expression.text, n.name.text));
        else visit(n.expression);
        return;
      }
      if (ts.isPropertyAssignment(n)) {
        visit(n.initializer);
        return;
      }
      if (ts.isShorthandPropertyAssignment(n)) {
        add(this.target(file, n.name.text, null));
        return;
      }
      if (ts.isIdentifier(n)) {
        add(this.target(file, n.text, null));
        return;
      }
      ts.forEachChild(n, visit);
    };
    if (ts.isShorthandPropertyAssignment(entry.node)) visit(entry.node);
    else ts.forEachChild(entry.node, visit);
    const line = (pos: number): number => info.source.getLineAndCharacterOfPosition(pos).line + 1;
    const out = { file, name, start: line(entry.node.getFullStart() + leading(entry.node, info.source)), end: line(entry.node.getEnd()), refs: [...refs] };
    this.memo.set(key, out);
    return out;
  }

  /** A template or client script: read whole, with the partials and scripts it uses. */
  private asset(key: string, file: string): Member | null {
    if (!this.files.has(file)) return null;
    const text = this.read(file);
    const refs = new Set<string>();
    if (file.endsWith('.hbs')) {
      for (const m of text.matchAll(/\{\{~?#?>\s*([\w./-]+)/g)) {
        const f = `src/views/partials/${m[1]}.hbs`;
        if (this.files.has(f)) refs.add(`${f}#`);
      }
      // Written `asset 'js/x.js'`, or as the address `/js/x.js`.
      for (const m of text.matchAll(/\bjs\/([\w./-]+\.js)/g)) {
        const f = `src/public/js/${m[1]}`;
        if (this.files.has(f)) refs.add(`${f}#`);
      }
    }
    const out = { file, name: '', start: 1, end: text.replace(/\n$/, '').split('\n').length, refs: [...refs] };
    this.memo.set(key, out);
    return out;
  }

  /** The views and triggers of a schema file, each from its own comment to its end. */
  private rules(file: string): Member[] {
    const lines = this.read(file).split('\n');
    const out: Member[] = [];
    lines.forEach((l, i) => {
      const m = /^CREATE (VIEW|TRIGGER)\s+(?:IF NOT EXISTS\s+)?(\w+)/.exec(l);
      if (!m) return;
      let start = i;
      while (start && lines[start - 1].startsWith('--')) start--;
      const last = m[1] === 'TRIGGER' ? /^END;/ : /;\s*(--.*)?$/;
      const end = lines.findIndex((x, k) => k >= i && last.test(x));
      out.push({ file, name: m[2], start: start + 1, end: (end < 0 ? lines.length - 1 : end) + 1, refs: [] });
    });
    return out;
  }

  /** Every member a file declares, the smallest parts only. */
  membersOf(file: string): string[] {
    if (file.endsWith('.sql')) return this.rules(file).map((r) => keyOf(file, r.name));
    if (!file.endsWith('.ts')) return [`${file}#`];
    const info = this.info(file);
    return [...info.nodes.keys()].filter((n) => !info.props.has(n)).map((n) => keyOf(file, n));
  }

  /** The keys a use of `name`, or `name.prop`, in a file reaches, for the trace's starts. */
  resolve(file: string, name: string, prop: string | null = null): string[] {
    return this.target(file, name, prop);
  }

  trace(starts: string[]): Trace {
    const seen = new Set<string>();
    const members: Member[] = [];
    const queue = [...starts];
    while (queue.length) {
      const key = queue.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const m = this.member(key);
      if (!m) continue;
      members.push(m);
      queue.push(...m.refs);
    }
    return { members, files: [...new Set(members.map((m) => m.file))].sort() };
  }
}

/** Offset past the blank lines before a node, so its comment is kept and the gap is not. */
function leading(node: ts.Node, source: ts.SourceFile): number {
  const text = source.text.slice(node.getFullStart(), node.getStart(source));
  return text.length - text.trimStart().length;
}
