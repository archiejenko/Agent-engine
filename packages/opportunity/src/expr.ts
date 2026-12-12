/**
 * The opportunity config's tiny rule grammar (PLAN.md §4): comparisons over named metrics, joined by
 * `&&` / `||`, with `!`, parentheses and `*` `+` `-` on numbers. It is PARSED into a tree and walked; it is
 * never handed to `eval`, `Function` or anything else that runs code (an architecture test checks this).
 *
 *   expr    := or
 *   or      := and ("||" and)*
 *   and     := unary ("&&" unary)*
 *   unary   := "!" unary | cmp
 *   cmp     := sum (("<" | "<=" | ">" | ">=" | "==" | "!=") sum)?
 *   sum     := prod (("+" | "-") prod)*
 *   prod    := atom ("*" atom)*
 *   atom    := number | true | false | name | "(" expr ")"
 *   name    := [a-z_][a-z0-9_]* ("." [a-z_][a-z0-9_]*)*      e.g. positive_replies, stage.spent_gbp
 */
export type Expr =
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "var"; name: string }
  | { t: "not"; e: Expr }
  | { t: "bin"; op: string; l: Expr; r: Expr };

export class ExprError extends Error {}

const TOKEN =
  /\s*(\d+(?:\.\d+)?|[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*|&&|\|\||<=|>=|==|!=|[<>!()*+-])/y;

function tokenize(src: string): string[] {
  if (src.length > 500) throw new ExprError("rule too long (500 characters at most)");
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m || m.index !== i) throw new ExprError(`can't read "${src.slice(i, i + 12)}"`);
    out.push(m[1] as string);
    i = TOKEN.lastIndex;
  }
  return out;
}

export function parseExpr(src: string): Expr {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const take = (t?: string) => {
    const x = toks[p];
    if (x === undefined || (t !== undefined && x !== t))
      throw new ExprError(`expected ${t ?? "more"} in "${src}"`);
    p++;
    return x;
  };
  const or = (): Expr => {
    let l = and();
    while (peek() === "||") {
      take();
      l = { t: "bin", op: "||", l, r: and() };
    }
    return l;
  };
  const and = (): Expr => {
    let l = unary();
    while (peek() === "&&") {
      take();
      l = { t: "bin", op: "&&", l, r: unary() };
    }
    return l;
  };
  const unary = (): Expr => {
    if (peek() === "!") {
      take();
      return { t: "not", e: unary() };
    }
    return cmp();
  };
  const cmp = (): Expr => {
    const l = sum();
    const op = peek();
    if (op && ["<", "<=", ">", ">=", "==", "!="].includes(op)) {
      take();
      return { t: "bin", op, l, r: sum() };
    }
    return l;
  };
  const sum = (): Expr => {
    let l = prod();
    while (peek() === "+" || peek() === "-") {
      const op = take();
      l = { t: "bin", op, l, r: prod() };
    }
    return l;
  };
  const prod = (): Expr => {
    let l = atom();
    while (peek() === "*") {
      take();
      l = { t: "bin", op: "*", l, r: atom() };
    }
    return l;
  };
  const atom = (): Expr => {
    const x = take();
    if (x === "(") {
      const e = or();
      take(")");
      return e;
    }
    if (/^\d/.test(x)) return { t: "num", v: Number(x) };
    if (x === "true" || x === "false") return { t: "bool", v: x === "true" };
    if (/^[a-z_]/.test(x)) return { t: "var", name: x };
    throw new ExprError(`unexpected "${x}" in "${src}"`);
  };
  const e = or();
  if (p !== toks.length) throw new ExprError(`unexpected "${toks[p]}" in "${src}"`);
  return e;
}

/** Every metric name a rule reads (the compiler checks each one is known). */
export function names(e: Expr, out = new Set<string>()): Set<string> {
  if (e.t === "var") out.add(e.name);
  else if (e.t === "not") names(e.e, out);
  else if (e.t === "bin") {
    names(e.l, out);
    names(e.r, out);
  }
  return out;
}

type Val = number | boolean;
/** Evaluates over metrics. A missing metric is an error, never a silent 0. */
export function evaluate(e: Expr, m: Record<string, Val>): Val {
  switch (e.t) {
    case "num":
    case "bool":
      return e.v;
    case "var": {
      if (!(e.name in m)) throw new ExprError(`no metric ${e.name}`);
      return m[e.name] as Val;
    }
    case "not":
      return !truthy(evaluate(e.e, m));
    case "bin": {
      if (e.op === "&&") return truthy(evaluate(e.l, m)) && truthy(evaluate(e.r, m));
      if (e.op === "||") return truthy(evaluate(e.l, m)) || truthy(evaluate(e.r, m));
      const l = evaluate(e.l, m);
      const r = evaluate(e.r, m);
      if (e.op === "==") return l === r;
      if (e.op === "!=") return l !== r;
      const [a, b] = [num(l), num(r)];
      switch (e.op) {
        case "<":
          return a < b;
        case "<=":
          return a <= b;
        case ">":
          return a > b;
        case ">=":
          return a >= b;
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
      }
      throw new ExprError(`unknown operator ${e.op}`);
    }
  }
}

const truthy = (v: Val) => (typeof v === "boolean" ? v : v !== 0);
const num = (v: Val) => {
  if (typeof v !== "number") throw new ExprError("a comparison needs numbers");
  return v;
};

/** The result of a whole rule is a yes/no. */
export const holds = (src: string, m: Record<string, Val>) => truthy(evaluate(parseExpr(src), m));
