import { describe, expect, it, vi } from "vitest";
import { err, ok } from "neverthrow";
import { createRunner } from "../frame-source/runner";
import type { Plugin } from "../frame-source/runner";

const prefixPlugin = (prefix: string): Plugin<string> => ({
  run: vi.fn((input: string) =>
    input.startsWith(prefix) ? ok(`${prefix}=${input.slice(prefix.length)}`) : err(input),
  ),
});

describe("createRunner", () => {
  it("returns err(input) when there are no plugins", () => {
    const result = createRunner<string>([])("a:x");
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toBe("a:x");
  });

  it("returns err(input) when no plugin matches", () => {
    const result = createRunner([prefixPlugin("a:"), prefixPlugin("b:")])("c:x");
    expect(result._unsafeUnwrapErr()).toBe("c:x");
  });

  it("uses the result of the first plugin that returns ok", () => {
    const result = createRunner([prefixPlugin("a:"), prefixPlugin("b:")])("b:x");
    expect(result._unsafeUnwrap()).toBe("b:=x");
  });

  it("does not call plugins after the first match", () => {
    const first = prefixPlugin("a:");
    const second = prefixPlugin("a:");
    createRunner([first, second])("a:x");
    expect(first.run).toHaveBeenCalledOnce();
    expect(second.run).not.toHaveBeenCalled();
  });
});

describe("createRunner with a non-string input", () => {
  type Pair = { readonly left: number; readonly right: number };
  const sumWhenEqual: Plugin<number, Pair> = {
    run: (input) => (input.left === input.right ? ok(input.left + input.right) : err(input)),
  };

  it("hands the matching plugin's value back", () => {
    expect(createRunner([sumWhenEqual])({ left: 2, right: 2 })._unsafeUnwrap()).toBe(4);
  });

  it("returns the very input object when nothing matches", () => {
    const input = { left: 1, right: 2 };
    expect(createRunner([sumWhenEqual])(input)._unsafeUnwrapErr()).toBe(input);
  });
});
