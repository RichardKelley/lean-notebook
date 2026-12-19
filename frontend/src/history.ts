import { leanCode } from './language.js';

// Cell order here describes the notebook on screen. Only kernel replies
// determine which version of a declaration is available to other cells.
type Book = ReadonlyMap<string, string>;

interface Check {
  code: string;
  saved?: boolean;
  inputs: Map<string, string | undefined>;
  order: string[];
  withdrawn: boolean;
}

function ids(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : undefined;
}

// A successful run can change elaboration implicitly or introduce names
// that were unavailable at the last check.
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
    // Several checks may refer to the same declaration. Bound the cache
    // so obsolete versions don't accumulate during a long session.
    let info = this.analyses.get(source);
    if (!info) {
      if (this.analyses.size >= 128) this.analyses.clear();
      info = analyze(source);
      this.analyses.set(source, info);
    }
    return info;
  }

  private relevant(previous: string | undefined, source: string, check: Check) {
    const info = this.inspect(source);
    if (info.implicit) return true;
    for (const name of info.names) {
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

  private capture(id: string, code: string, dependencies: unknown, layout: Book, missing: string[] = []): Check {
    const inputs = new Map<string, string | undefined>();
    const names = ids(dependencies);
    for (const name of names ?? this.inferredInputs(id, code, layout)) {
      inputs.set(name, names ? this.published.get(name) ?? layout.get(name) : layout.get(name));
    }
    // A proof may be opened before its helper runs, or revisited after the
    // kernel withdrew it. Only associate an unknown name with a unique cell.
    for (const name of new Set(missing)) {
      const matches = [...layout].filter(([key, source]) => key !== id && this.inspect(source).names.has(name));
      if (matches.length === 1) {
        const [key] = matches[0];
        inputs.set(key, this.published.get(key));
      }
    }
    const order: string[] = [];
    for (const key of layout.keys()) {
      if (key === id || inputs.has(key)) order.push(key);
    }
    return { code, inputs, order, withdrawn: false };
  }

  restored(id: string, layout: Book) {
    if (!this.outputs.has(id)) {
      this.outputs.set(id, { ...this.capture(id, layout.get(id)!, undefined, layout), saved: true });
    }
  }

  saved(id: string) {
    return this.outputs.get(id)?.saved === true;
  }

  available(id: string) {
    return this.published.has(id);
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
    const affected = this.updateContext(id, code, layout, success, invalidated);
    this.outputs.set(id, this.capture(id, code, dependencies, layout));
    return affected;
  }

  rebuilt(id: string, code: string, layout: Book, dependencies: unknown, invalidated: unknown) {
    const affected = this.updateContext(id, code, layout, true, invalidated);
    // A rebuild publishes declarations but doesn't replace output. An
    // earlier result for different source must continue to say Stale.
    if (!this.reason(id, layout)) {
      this.outputs.set(id, this.capture(id, code, dependencies, layout));
    }
    return affected;
  }

  private updateContext(id: string, code: string, layout: Book, success: boolean, invalidated: unknown) {
    const affected = new Set<string>();
    // A helper can be restored with identical source after an earlier run
    // withdrew it. Compare with the kernel, not just the text of the preview.
    const previous = this.published.get(id);
    const newlyAvailable = success && previous !== code;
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
        // A failed check may mention a withdrawn input. Restoring it with
        // identical text makes that error obsolete too.
        const changedInput = check.inputs.has(id)
          ? success && (check.inputs.get(id) !== code || (!check.saved && previous === undefined))
          : newlyAvailable && following.has(key) && this.relevant(previous, code, check);
        if (changedInput || removed.some(name => key === name || check.inputs.has(name))) {
          check.withdrawn = true;
        }
        if (results === this.previews && key !== id && newlyAvailable && check.inputs.has(id)) {
          check.withdrawn = true;
          affected.add(key);
        }
      }
    }
    return affected;
  }

  // An explicit success is the only trigger. Test readiness again when a
  // queued check starts and when it returns, since the notebook can change.
  canRefresh(id: string, current: Book) {
    const check = this.previews.get(id);
    if (!check?.withdrawn || check.code !== current.get(id)) return false;
    for (const key of check.inputs.keys()) {
      if (!current.has(key) || !this.published.has(key)) return false;
    }
    return this.sameOrder(id, check, current);
  }

  previewed(id: string, code: string, dependencies: unknown, layout: Book, missing: string[] = []) {
    this.previews.set(id, this.capture(id, code, dependencies, layout, missing));
  }

  closePreview(id: string) {
    this.previews.delete(id);
  }

  restart() {
    this.previews.clear();
    this.published.clear();
    for (const check of this.outputs.values()) check.saved = true;
  }

  // Renumbering cells or moving an unrelated definition doesn't change the
  // relative order of this proof and its inputs.
  private sameOrder(id: string, check: Check, current: Book) {
    let index = 0;
    for (const key of current.keys()) {
      if ((key === id || check.inputs.has(key)) && check.order[index++] !== key) return false;
    }
    return index === check.order.length;
  }

  private rerunInputs(check: Check, current: Book) {
    // A helper with an unexecuted edit is still available in the kernel.
    const pending: string[] = [];
    const fallback = 'Rerun the required cells in dependency order. ';
    for (const key of check.inputs.keys()) {
      if (!current.has(key) || this.published.has(key)) continue;
      pending.push(key);
      if (pending.length > 3) return fallback;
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
    // Only a cell's own output follows its editor text. Dependencies follow
    // the kernel versions recorded by updateContext, even after a failed run.
    let missing = false;
    for (const [key, source] of check.inputs) {
      if (!current.has(key) && check.order.includes(key)) {
        return 'Restore the deleted cell or remove the reference to it. ' + refresh;
      }
      if (source === undefined && current.has(key) && !this.published.has(key)) missing = true;
    }
    if (!this.sameOrder(id, check, current)) {
      return 'The cell order changed. Run the cells this one depends on first. ' + refresh;
    }
    if (check.withdrawn || missing) {
      const cause = missing ? 'A required definition is unavailable. ' : 'The kernel state changed. ';
      const steps = this.rerunInputs(check, current);
      return cause + steps + (live && steps
        ? 'Live goals will refresh after the required cells run successfully.' : refresh);
    }
    if (!live && current.get(id) !== check.code) {
      return 'This cell was edited. ' + refresh;
    }
  }
}
