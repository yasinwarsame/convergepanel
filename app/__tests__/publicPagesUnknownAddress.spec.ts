/**
 * An address under a public content page that no page has answers 404 (E-15).
 *
 * app/loading.tsx starts the answer, with status 200, before a page is rendered, so `notFound()` in the page comes too
 * late to set the status. The public pages know every address they have when they are built; `dynamicParams = false`
 * makes the router answer 404 to any other one, before anything is rendered.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import * as learn from "@/app/learn/[slug]/page";
import * as solutions from "@/app/solutions/[slug]/page";
import * as useCases from "@/app/use-cases/[slug]/page";
import { LEARN_PAGES } from "@/lib/learn/pages";
import { PAGES } from "@/lib/pseo/pages";
import { PILLARS } from "@/lib/solutions/pages";

const APP = join(__dirname, "..");

function pageFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name);
    if (name === "__tests__") return [];
    return statSync(file).isDirectory() ? pageFiles(file) : name === "page.tsx" ? [file] : [];
  });
}

describe("public content pages: an unknown address is a 404", () => {
  it.each([
    ["learn", learn, LEARN_PAGES],
    ["solutions", solutions, PILLARS],
    ["use-cases", useCases, PAGES],
  ])("/%s: every page is built, and no other address is served", async (_name, page, contents) => {
    expect(page.dynamicParams).toBe(false);
    const built = await page.generateStaticParams();
    expect(built.map((p) => p.slug)).toEqual(contents.map((c) => c.slug));
    expect(built.length).toBeGreaterThan(0);
  });

  it("these are all the pages whose addresses are known when they are built", () => {
    const known = pageFiles(APP).filter((file) => readFileSync(file, "utf8").includes("generateStaticParams"));
    expect(known.map((file) => relative(APP, file)).sort()).toEqual(["learn/[slug]/page.tsx", "solutions/[slug]/page.tsx", "use-cases/[slug]/page.tsx"]);
  });
});
