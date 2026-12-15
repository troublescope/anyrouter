import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

// Compile production D1 statements against a fresh migrated schema. Preparing
// (without executing) checks joins, unqualified columns, RETURNING and writes.
const db = new DatabaseSync(':memory:');
const migrations = readdirSync('migrations').filter(name => name.endsWith('.sql')).sort();
for (const file of migrations) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
const fragments = new Map([['unavailable','@none'],['rejected','@router']]);
const queries = [];
for (const path of readdirSync('src',{recursive:true}).filter(path => path.endsWith('.ts'))) {
  const file = `src/${path}`;
  const source = ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      if (['keyFields','logQuery','INSERT_USAGE','costFilter','costPeriod','costMeasures'].includes(node.name.getText())) fragments.set(node.name.getText(),node.initializer.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'prepare') {
      queries.push(node.arguments[0]);
    }
    ts.forEachChild(node,visit);
  }
  visit(source);
}

function variants(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isConditionalExpression(node)) return [...variants(node.whenTrue),...variants(node.whenFalse)];
  if (ts.isTemplateExpression(node)) {
    let parts = [node.head.text];
    for (const span of node.templateSpans) {
      const values = variants(span.expression);
      parts = parts.flatMap(prefix => values.map(value => prefix + value + span.literal.text));
    }
    return parts;
  }
  const name = node.getText();
  if (name === 'placeholders') return [node.getSourceFile().fileName.endsWith('routes.ts') ? '(?,?,?)' : '?'];
  if (fragments.has(name)) return [fragments.get(name)];
  throw new Error(`Unresolved SQL expression ${name}`);
}

let count = 0;
for (const query of queries) {
  try {
    for (const sql of variants(query)) { db.prepare(sql); count++; }
  } catch (error) {
    const source = query.getSourceFile();
    console.error(`${source.fileName}:${source.getLineAndCharacterOfPosition(query.getStart()).line+1} ${error.message}`);
    process.exitCode = 1;
  }
}
db.close();
if (!count || !migrations.length) throw new Error('Empty schema check');
if (!process.exitCode) console.log(`Compiled ${count} D1 statements against ${migrations.length} migrations in memory.`);
