import { format, parse, split } from "@tab/money";
import { useState } from "react";

export function App() {
  const [bill, setBill] = useState("");
  const [people, setPeople] = useState("2");
  const pence = parse(bill);
  const count = /^[1-9]\d?$/.test(people) ? Number(people) : undefined;

  return (
    <main>
      <h1>Split the bill</h1>
      <label>
        Bill in pounds
        <input inputMode="decimal" value={bill} onChange={(e) => setBill(e.target.value)} />
      </label>
      <label>
        People
        <input inputMode="numeric" value={people} onChange={(e) => setPeople(e.target.value)} />
      </label>
      {pence === undefined || count === undefined ? (
        <p>Type the bill, and how many of you there are, up to 99.</p>
      ) : (
        <ol aria-label="Shares">
          {split(pence, count).map((share, i) => (
            <li key={i}>{format(share)}</li>
          ))}
        </ol>
      )}
    </main>
  );
}
