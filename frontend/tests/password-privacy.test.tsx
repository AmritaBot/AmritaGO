import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/components/chat/markdown";
import { SecretText } from "../src/components/ui/secret-text";
import { PASSWORD_MASK, protectPasswords } from "../src/lib/secrets";

for (const streaming of [true, false]) {
  const render = (content: string) =>
    renderToStaticMarkup(<Markdown content={content} streaming={streaming} />);

  test(`escaped backticks do not exempt passwords (streaming=${streaming})`, () => {
    for (const ending of ["</pwd> `", "</pw", "`", ""]) {
      const html = render("\\`密码 <pwd>mysecret" + ending);
      expect(html).not.toContain("mysecret");
      expect(html).toContain(PASSWORD_MASK);
    }
  });

  test(`literal examples stay code, not chips (streaming=${streaming})`, () => {
    const html = render(
      "`amrita-pwd:0` and ``<pwd>inline`example</pwd>``\n\n" +
      "~~~txt\n<pwd>fenced</pwd>\n~~~\n\n<pwd>private-value</pwd>",
    );
    expect(html).toContain("amrita-pwd:0");
    expect(html).toContain("inline`example");
    expect(html).toContain("fenced");
    expect(html).not.toContain("private-value");
    expect(html.match(/••••••••/g)).toHaveLength(1);
  });

  test(`no partial or completed password in idle DOM (streaming=${streaming})`, () => {
    const value = "secret*`hi`*\n\n$abc$<b>hello</b>tail";
    const source = `<pwd>${value}</pwd>`;
    for (let end = 11; end <= source.length; end++) {
      const html = render(source.slice(0, end));
      expect(html).not.toContain("secret");
      expect(html).not.toContain("tail");
      expect(html).toContain(PASSWORD_MASK);
    }
    expect([...protectPasswords(source, "test").values.values()]).toEqual([value]);
  });

  test(`a password cannot open a code span over its neighbor (streaming=${streaming})`, () => {
    const html = render("<pwd>foo`</pwd> <pwd>secret`</pwd>");
    expect(html).not.toContain("secret`");
    expect(html.match(/••••••••/g)).toHaveLength(2);
  });
}

test("occupied placeholder namespace is not reused", () => {
  const result = protectPasswords("`amrita-pwd:test:0` <pwd>value</pwd>", "test");
  expect(result.values.has("amrita-pwd:test:0")).toBeFalse();
  expect([...result.values.values()]).toEqual(["value"]);
});

test("unmarked content uses stable context and credentials stay out of hidden DOM", () => {
  expect(protectPasswords("plain", "a").values).toBe(protectPasswords("next", "b").values);
  const html = renderToStaticMarkup(<SecretText text="sk-exampletoken0123456789" />);
  expect(html).not.toContain("exampletoken");
  expect(html).not.toContain('role="tooltip"');
});
