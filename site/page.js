/* global document, getSelection, navigator, setTimeout */
import { PARTS, commands, fits, settle } from "./commands.js";

const $ = (id) => document.getElementById(id);

for (const button of document.querySelectorAll(".cmd button"))
  button.addEventListener("click", async () => {
    const pre = button.parentElement.querySelector("pre");
    try {
      await navigator.clipboard.writeText(pre.textContent.trim());
      button.textContent = "Copied";
      $("said").textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(pre);
      button.textContent = "Selected";
      $("said").textContent = "Selected, ready to copy";
    }
    setTimeout(() => {
      button.textContent = "Copy";
      $("said").textContent = "";
    }, 1600);
  });

let chosen = { tickets: "github", code: "github", agent: "claude-code", sandbox: "docker" };
const inputs = [...document.querySelectorAll(".parts input")];

function show() {
  for (const input of inputs) {
    input.checked = chosen[input.name] === input.value;
    input.disabled = !fits(input.name, input.value, chosen);
  }
  const { init, run } = commands(chosen);
  $("init").textContent = init;
  $("run").textContent = run;
  for (const need of document.querySelectorAll("[data-for]"))
    need.hidden = !need.dataset.for.split(" ").includes(chosen[need.dataset.part]);
}

for (const input of inputs)
  input.addEventListener("change", () => {
    const before = { ...chosen, [input.name]: input.value };
    chosen = settle(before);
    const moved = Object.keys(chosen).filter((part) => chosen[part] !== before[part]);
    $("moved").textContent = moved
      .map((part) => `Changed to ${PARTS[part][chosen[part]]}, which goes with that choice.`)
      .join(" ");
    show();
  });
show();
