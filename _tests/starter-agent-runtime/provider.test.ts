import { describe, expect, test } from "bun:test";
import { loadStarterProvider } from "./load-starter-agent-runtime";

describe("starter provider declaration", () => {
  test("starter declares an empty credential requirement and no capabilities", async () => {
    const declaration = (await loadStarterProvider()).default;
    expect(declaration.label).toBe("starter");
    expect(Object.keys(declaration.credentialElements).length).toBe(0);
    expect([...declaration.declaredCapabilities]).toEqual([]);
  });

  test("starter initializes from empty material", async () => {
    const declaration = (await loadStarterProvider()).default;
    expect(await declaration.initialize({}, { client: null })).toEqual({ outcome: "initialized", world: {} });
  });

  test("starter refuses non-object material", async () => {
    const declaration = (await loadStarterProvider()).default;
    expect(await declaration.initialize("material" as never, { client: null })).toMatchObject({ outcome: "refused" });
  });
});
