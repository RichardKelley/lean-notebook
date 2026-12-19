import { leanCode } from './language.js';

// Cell order here describes the notebook on screen. Only kernel replies
// determine which version of a declaration is available to other cells.
type Book = ReadonlyMap<string, string>;

interface Check {
  code: string;
  saved?: boolean;
  inputs: Map<string, string | undefined>;
  above: Map<string, string>;
  order: string[];
  withdrawn: boolean;
}

function ids(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : undefined;
}

// Before a draft runs, look for commands that can affect elaboration
// implicitly and for names that were unavailable at the last check.
const contextual = new Set([
  '@[', 'import', 'module', 'prelude', 'open', 'namespace', 'section', 'end', 'variable',
  'include', 'omit', 'universe', 'set_option', 'attribute', 'instance', 'notation', 'infix',
  'infixl', 'infixr', 'prefix', 'postfix', 'syntax', 'macro', 'macro_rules', 'elab', 'export',
  'class', 'structure', 'inductive', 'deriving'
]);
const named = new Set(['def', 'abbrev', 'theorem', 'lemma', 'axiom', 'opaque']);
const command = /^[ \t]*(?:(?:public|private|protected|local|scoped|meta|noncomputable|unsafe|partial)\s+)*(@\[|#?\w+)/gm;
const declaredName = /^\s+(?:[\p{L}_][\p{L}\p{M}\p{N}_'!?]*\.)*(«[^»]+»|[\p{L}_][\p{L}\p{M}\p{N}_'!?]*)/u;

function analyze(source: string) {
  const code = leanCode(source);
  const names = new Set<string>();
  let implicit = false;
  for (const match of code.matchAll(command)) {
    if (contextual.has(match[1])) implicit = true;
    if (named.has(match[1])) {
      const name = declaredName.exec(code.slice(match.index + match[0].length));
      if (name) names.add(name[1]);
    }
  }
  const words = new Set(code.match(/«[^»]+»|[\p{L}_][\p{L}\p{M}\p{N}_'!?]*/gu));
  const unknown = !!code.trim() && !names.size && !/^\s*(?:#eval|#check|#print|example)\b/.test(code);
  return { names, words, implicit, unknown };
}

export class History {
  private readonly published = new Map<string, string>();
  private readonly outputs = new Map<string, Check>();
  private readonly previews = new Map<string, Check>();
  private readonly analyses = new Map<string, ReturnType<typeof analyze>>();

  private inspect(source: string) {
    // All later cells see the same draft during a keystroke. Parse it once
    // and bound the number of obsolete revisions retained while typing.
    let info = this.analyses.get(source);
    if (!info) {
      if (this.analyses.size >= 128) this.analyses.clear();
      info = analyze(source);
      this.analyses.set(source, info);
    }
    return info;
  }

  private relevant(id: string, source: string, check: Check) {
    const previous = check.above.get(id);
    if (previous === source) return false;
    const draft = this.inspect(source);
    if (draft.implicit) return true;
    for (const name of draft.names) {
      // Lean already ruled out a dependency on an existing name. In
      // particular, a shadowing local is not a reference to that declaration.
      if (previous && this.inspect(previous).names.has(name)) continue;
      if (this.inspect(check.code).words.has(name)) return true;
      for (const input of check.inputs.values()) {
        if (input && this.inspect(input).words.has(name)) return true;
      }
    }
    return false;
  }

  // Saved outputs and older kernels lack Lean references. Follow possible
  // names through preceding declarations, including helpers and ambiguous
  // names. Keep unknown commands and implicit context conservatively.
  private inferredInputs(id: string, code: string, layout: Book) {
    const providers = new Map<string, string[]>();
    const implicit: string[] = [];
    const seen = new Set<string>();
    const inputs = new Set<string>();
    // Record each helper after its inputs so the tooltip gives a usable
    // run order, even when a definition was moved below its first use.
    const include = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      for (const word of this.inspect(layout.get(key)!).words) {
        for (const provider of providers.get(word) ?? []) include(provider);
      }
      inputs.add(key);
    };
    for (const [key, source] of layout) {
      if (key === id) break;
      const info = this.inspect(source);
      if (info.implicit || info.unknown) implicit.push(key);
      for (const name of info.names) {
        const keys = providers.get(name) ?? [];
        keys.push(key);
        providers.set(name, keys);
      }
    }
    for (const key of implicit) include(key);
    for (const word of this.inspect(code).words) {
      for (const key of providers.get(word) ?? []) include(key);
    }
    return inputs;
  }

  private capture(id: string, code: string, dependencies: unknown, layout: Book): Check {
    const inputs = new Map<string, string | undefined>();
    const names = ids(dependencies);
    for (const name of names ?? this.inferredInputs(id, code, layout)) {
      inputs.set(name, names ? this.published.get(name) ?? layout.get(name) : layout.get(name));
    }
    const above = new Map<string, string>();
    const order: string[] = [];
    let preceding = true;
    for (const [key, source] of layout) {
      if (key === id) preceding = false;
      if (key === id || inputs.has(key)) order.push(key);
      else if (preceding) above.set(key, source);
    }
    return { code, inputs, above, order, withdrawn: false };
  }

  restored(id: string, layout: Book) {
    if (!this.outputs.has(id)) {
      this.outputs.set(id, { ...this.capture(id, layout.get(id)!, undefined, layout), saved: true });
    }
  }

  saved(id: string) {
    return this.outputs.get(id)?.saved === true;
  }

  // A new tab can attach to an existing kernel. Only adopt its actual
  // committed versions, never infer publication from an execution count.
  reconnect(cells: unknown, layout: Book) {
    if (!Array.isArray(cells) || !cells.every(row =>
      Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string')) return;
    for (const [id, code] of cells) this.published.set(id, code);
    for (const [id, code, dependencies] of cells) {
      if (layout.get(id) === code && !this.reason(id, layout)) {
        this.outputs.set(id, this.capture(id, code, dependencies, layout));
      }
    }
  }

  executed(id: string, code: string, layout: Book, dependencies: unknown, success: boolean,
           invalidated: unknown) {
    this.updateContext(id, code, layout, success, invalidated);
    this.outputs.set(id, this.capture(id, code, dependencies, layout));
  }

  rebuilt(id: string, code: string, layout: Book, dependencies: unknown, invalidated: unknown) {
    this.updateContext(id, code, layout, true, invalidated);
    // A rebuild publishes declarations but doesn't replace output. An
    // earlier result for different source must continue to say Stale.
    if (!this.reason(id, layout)) {
      this.outputs.set(id, this.capture(id, code, dependencies, layout));
    }
  }

  private updateContext(id: string, code: string, layout: Book, success: boolean, invalidated: unknown) {
    const removed = ids(invalidated) ?? [];
    for (const key of removed) this.published.delete(key);
    if (success) this.published.set(id, code);
    // Undo can remove an inserted command from the notebook, but cannot
    // undo a successful run of that command in the kernel.
    const order = [...layout.keys()];
    const following = new Set(order.slice(order.indexOf(id) + 1));
    // The kernel can drop a proof altogether. Queries such as #eval are
    // absent from replayed source, so also check their recorded inputs.
    for (const results of [this.outputs, this.previews]) {
      for (const [key, check] of results) {
        const changedInput = check.inputs.has(id)
          ? check.inputs.get(id) !== code
          : following.has(key) && this.relevant(id, code, check);
        if ((success && changedInput) || removed.some(name => key === name || check.inputs.has(name))) {
          check.withdrawn = true;
        }
      }
    }
  }

  previewed(id: string, code: string, dependencies: unknown, layout: Book) {
    this.previews.set(id, this.capture(id, code, dependencies, layout));
  }

  closePreview(id: string) {
    this.previews.delete(id);
  }

  restart() {
    this.previews.clear();
    this.published.clear();
    for (const check of this.outputs.values()) check.saved = true;
  }

  private rerunInputs(check: Check, current: Book) {
    // Before execution, an edit will also invalidate helpers that use it.
    // Afterwards the kernel tells us which declarations it actually dropped.
    const pending: string[] = [];
    const fallback = 'Rerun the required cells in dependency order. ';
    for (const key of check.inputs.keys()) {
      if (!current.has(key)) continue;
      const helper = this.outputs.get(key);
      if (this.published.get(key) !== current.get(key) || pending.some(input => helper?.inputs.has(input))) {
        pending.push(key);
        if (pending.length > 3) return fallback;
      }
    }
    if (!pending.length) return '';
    // Lean reports inputs in execution order, which can differ from display order.
    const names = pending.map(key => {
      const [name] = this.inspect(current.get(key) ?? '').names;
      return name && name.length <= 40 ? '“' + name + '”' : undefined;
    });
    if (names.some(name => !name)) return fallback;
    return 'Rerun the ' + names.join(' cell, then the ') + ' cell. ';
  }

  reason(id: string, current: Book, live = false): string | undefined {
    const check = (live ? this.previews : this.outputs).get(id);
    if (!check) return;
    const refresh = live
      ? 'Click inside this proof to refresh the goals.'
      : 'Run this cell with Ctrl+Enter to update the output.';
    let changed = false;
    for (const [key, source] of check.inputs) {
      if (!current.has(key) && check.order.includes(key)) {
        return 'Restore the deleted cell or remove the reference to it. ' + refresh;
      }
      if (current.has(key) && current.get(key) !== source) changed = true;
    }
    if (check.withdrawn || changed) {
      const cause = check.withdrawn ? 'The kernel state changed. ' : 'A definition used here changed. ';
      return cause + this.rerunInputs(check, current) + refresh;
    }
    if (!live && current.get(id) !== check.code) {
      return 'This cell was edited. ' + refresh;
    }
    // Compare relative order only. Renumbering cells or moving an unrelated
    // definition should not invalidate an otherwise unchanged chain.
    let index = 0;
    let above = true;
    for (const [key, source] of current) {
      if (key === id) above = false;
      if (key === id || check.inputs.has(key)) {
        if (key !== check.order[index++]) {
          return 'The cell order changed. Run the cells this one depends on first. ' + refresh;
        }
      } else if (above && this.relevant(key, source, check)) {
        return 'A cell above may affect this result. Run that cell first. ' + refresh;
      }
    }
  }
}
