// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ByokCombobox } from "./byok-combobox";

function combobox(onCommit: () => void, onOpenChange: (open: boolean) => void) {
  return render(
    <ByokCombobox
      disabled={false}
      id="endpoint"
      label="Endpoint"
      onCommit={onCommit}
      onOpenChange={onOpenChange}
      onValueChange={() => {}}
      open
      options={[]}
      placeholder="https://"
      value=""
    />,
  );
}

test("keeps an Enter that picks an input method candidate from settling the value", () => {
  const onCommit = vi.fn();
  const onOpenChange = vi.fn();
  const view = combobox(onCommit, onOpenChange);
  const field = view.getByRole("combobox");
  // Browsers report the Enter that picks a candidate as the 229 key code.
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(onCommit).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("stays usable while only its trailing control is disabled", () => {
  const view = render(
    <ByokCombobox
      disabled={false}
      id="model"
      label="Model"
      onOpenChange={() => {}}
      onValueChange={() => {}}
      open={false}
      options={[]}
      placeholder="provider/model-name"
      trailing={
        <button disabled type="button">
          List models
        </button>
      }
      value=""
    />,
  );
  const field = view.getByRole("combobox");
  expect(field).toBeEnabled();
  expect(field.parentElement).not.toHaveClass("pointer-events-none");
  expect(field.parentElement).not.toHaveClass("opacity-50");
});

test("toggles multiple options without closing the listbox in multi-select mode", () => {
  const toggled: string[] = [];
  const onOpenChange = vi.fn();
  const view = render(
    <ByokCombobox
      disabled={false}
      id="multi-model"
      label="Model"
      onOpenChange={onOpenChange}
      onToggleOption={(value) => toggled.push(value)}
      onValueChange={() => {}}
      open
      options={[
        { value: "openai/gpt-5" },
        { value: "anthropic/claude-sonnet-4-5" },
      ]}
      placeholder="Add another model…"
      selectedValues={["openai/gpt-5"]}
      value=""
    />,
  );
  const listbox = view.getByRole("listbox");
  expect(listbox).toHaveAttribute("aria-multiselectable", "true");
  expect(view.getByRole("option", { name: "openai/gpt-5" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    view.getByRole("option", { name: "anthropic/claude-sonnet-4-5" }),
  ).toHaveAttribute("aria-selected", "false");
  fireEvent.click(
    view.getByRole("option", { name: "anthropic/claude-sonnet-4-5" }),
  );
  expect(toggled).toEqual(["anthropic/claude-sonnet-4-5"]);
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});
