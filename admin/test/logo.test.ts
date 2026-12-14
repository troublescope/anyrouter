import { afterEach, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import Logo from "../src/Logo.svelte";

afterEach(() => { cleanup(); delete document.documentElement.dataset.theme; });

for (const theme of ["light","dark"]) {
  it.each([true,false])(`keeps the ${theme} logo accessible when collapsed=%s`, collapsed => {
    document.documentElement.dataset.theme = theme;
    const {container,getByRole} = render(Logo,{collapsed});
    expect(getByRole("img", {name:/^any\s?router$/})).toBeTruthy();
    const mark = container.querySelector("svg")!;
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.getAttribute("viewBox")).toBe("0 0 32 32");
    const word = container.querySelector(".wordmark")!;
    expect(word.textContent).toBe("anyrouter");
    expect(word.classList.contains("visually-hidden")).toBe(collapsed);
  });
}
