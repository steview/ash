import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { App } from "../src/App";

afterEach(cleanup);

const fill = async (label: string, text: string): Promise<void> => {
  const input = screen.getByLabelText(label);
  await userEvent.clear(input);
  await userEvent.type(input, text);
};
const shares = (): (string | null)[] =>
  screen.getAllByRole("listitem").map((item) => item.textContent);

test("shows what each person pays", async () => {
  render(<App />);
  await fill("Bill in pounds", "10");
  await fill("People", "3");
  expect(shares()).toEqual(["£3.34", "£3.33", "£3.33"]);
});

test("asks for what is missing", async () => {
  render(<App />);
  await fill("Bill in pounds", "ten");
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.getByText(/Type the bill/)).toBeDefined();
});
