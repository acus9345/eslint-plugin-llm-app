import type { Rule } from "eslint";
import type * as ESTree from "estree";
import { docsUrl, FUNCTION_TYPES, memberPath, walk } from "../utils.js";

type Loop = ESTree.WhileStatement | ESTree.DoWhileStatement | ESTree.ForStatement;

/** `true`, `1`, `!0`, a missing `for` test, or a bare flag such as `!done`. */
function isUnbounded(test: ESTree.Expression | null | undefined): boolean {
  if (!test) return true;
  switch (test.type) {
    case "Literal":
      return Boolean(test.value);
    case "Identifier":
    case "MemberExpression":
      return true;
    case "UnaryExpression":
      return test.operator === "!" && (test.argument.type === "Literal" ? !test.argument.value : isUnbounded(test.argument));
    default:
      return false;
  }
}

/**
 * Whether `root` changes what the loop tests, outside `skip`: `retries--`, `done = true`, `node = node.next`,
 * or `queue.shift()` when the test is `queue.length`. Setting the flag to a value that keeps the loop going doesn't count.
 */
function changesTest(root: ESTree.Node, skip: Set<ESTree.Node>, test: ESTree.Expression): boolean {
  let tested: ESTree.Node = test;
  let runsWhile = true;
  while (tested.type === "UnaryExpression") {
    tested = tested.argument;
    runsWhile = !runsWhile;
  }
  if (tested.type !== "Identifier" && tested.type !== "MemberExpression") return false;
  const path = memberPath(tested);
  if (path.includes("[]") || path.includes("()")) return false;
  const last = path[path.length - 1];
  const collection = path.length > 1 && (last === "length" || last === "size") ? path.slice(0, -1).join(".") : undefined;
  const isTested = (node: ESTree.Node) => memberPath(node).join(".") === path.join(".");

  let found = false;
  walk(root, (n) => {
    if (found || skip.has(n) || FUNCTION_TYPES.has(n.type)) return false;
    if (n.type === "UpdateExpression") found = isTested(n.argument);
    else if (n.type === "AssignmentExpression") {
      const keepsGoing = n.operator === "=" && n.right.type === "Literal" && Boolean(n.right.value) === runsWhile;
      found = !keepsGoing && isTested(n.left);
    } else if (n.type === "CallExpression" && collection !== undefined) {
      const callee = memberPath(n.callee);
      found = REMOVES.has(callee[callee.length - 1] ?? "") && callee.slice(0, -1).join(".") === collection;
    }
    return !found;
  });
  return found;
}

/** Methods that make an array, Set or Map smaller. */
const REMOVES = new Set(["shift", "pop", "splice", "delete", "clear"]);

const LOOP_TYPES = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

/** Whether `root` has a `throw`, `return`, `break` out of the loop, or `process.exit()`, outside `skip`. */
function hasExit(root: ESTree.Node, skip: Set<ESTree.Node>, loopLabel?: string): boolean {
  let found = false;
  const visit = (node: ESTree.Node, depth: number) => {
    walk(node, (n) => {
      if (found || skip.has(n) || FUNCTION_TYPES.has(n.type)) return false;
      if (n.type === "ThrowStatement" || n.type === "ReturnStatement") found = true;
      else if (n.type === "BreakStatement") {
        if (n.label ? n.label.name === loopLabel : depth === 0) found = true;
      } else if (n.type === "CallExpression" && memberPath(n.callee).join(".") === "process.exit") found = true;
      else if (n !== node && (LOOP_TYPES.has(n.type) || n.type === "SwitchStatement")) {
        visit(n, depth + 1);
        return false;
      }
      return !found;
    });
  };
  visit(root, 0);
  return found;
}

function containsCall(node: ESTree.Node): boolean {
  let found = false;
  walk(node, (n) => {
    if (found || FUNCTION_TYPES.has(n.type)) return false;
    if (n.type === "CallExpression" || n.type === "AwaitExpression" || n.type === "NewExpression") found = true;
    return !found;
  });
  return found;
}

const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow retry loops that never give up",
      recommended: true,
      url: docsUrl("no-unbounded-retry"),
    },
    schema: [],
    messages: {
      unbounded:
        "This retry loop has no limit: if the call keeps failing (rate limit, outage, invalid request) it retries forever. Cap the attempts and back off between them.",
    },
  },
  create(context) {
    function check(loop: Loop) {
      if (!isUnbounded(loop.test)) return;
      // Find the try statements directly in this loop (not in nested loops or functions).
      const tries: ESTree.TryStatement[] = [];
      walk(loop.body, (n) => {
        if (FUNCTION_TYPES.has(n.type) || (n !== loop.body && LOOP_TYPES.has(n.type))) return false;
        if (n.type === "TryStatement" && n.handler) tries.push(n);
      });
      const retrying = tries.filter((t) => containsCall(t.block));
      if (!retrying.length) return;
      // Exits inside the try block are the success path. Anywhere else is a limit.
      const parent = (loop as Rule.Node).parent as ESTree.Node | undefined;
      const label = parent?.type === "LabeledStatement" ? parent.label.name : undefined;
      const skip = new Set<ESTree.Node>(retrying.map((t) => t.block));
      if (hasExit(loop.body, skip, label)) return;
      const update = loop.type === "ForStatement" ? loop.update : undefined;
      if (loop.test && [loop.body, update].some((part) => part && changesTest(part, skip, loop.test!))) return;
      context.report({ node: loop, loc: loop.loc ? { start: loop.loc.start, end: loop.body.loc!.start } : undefined, messageId: "unbounded" } as Rule.ReportDescriptor);
    }
    return { WhileStatement: check, DoWhileStatement: check, ForStatement: check };
  },
};

export default rule;
