const assert = require('node:assert/strict');

// WCAG 2.2 AA by tag; a rule list cannot be mixed with tags in one axe run.
exports.screen = async page => {
  const failures = await page.evaluate(async () => {
    const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
    const result = await axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return result.violations.flatMap(rule =>
      rule.nodes.map(node => [rule.id, node.target, node.failureSummary]));
  });
  assert.deepEqual(failures, []);
};
