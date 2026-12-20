// Retain each occurrence, including its date and contract, under the source section.
export function groupIssues(issues: readonly string[]) {
  const groups = new Map<string, string[]>();
  for (const issue of issues) {
    const account = issue.match(/^([A-Z0-9-]+) (?:#|·)/)?.[1];
    const source = issue.match(/#\d+/)?.[0];
    const section = issue.match(/OpenPositions|Trades|CashTransactions/)?.[0];
    const key = section ? [account, source, section].filter(Boolean).join(" · ") : issue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(issue);
  }
  return groups;
}

export function IssueList({ issues }: { issues?: readonly string[] }) {
  if (!issues?.length) return null;
  const groups = groupIssues(issues);
  return <details className="issues" onClick={event => event.stopPropagation()}>
    <summary>待核事项 · {groups.size} 组，共 {issues.length} 次</summary>
    {[...groups].map(([key, entries]) => entries.length === 1
      ? <div key={key}>{entries[0]}</div>
      : <details key={key}>
        <summary>{key} · {entries.length} 次</summary>
        {entries.map((entry, index) => <div key={index}>{entry}</div>)}
      </details>)}
  </details>;
}
