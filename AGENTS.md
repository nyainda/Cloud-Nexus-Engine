# Agent Engineering Rules

These rules apply to every agent, coding assistant, and human contributor working in this repository. They are mandatory for all feature work that touches the API, database, queries, schema, migrations, background jobs, or analytics.

## 1. Protect production D1 usage

This application uses one Cloudflare D1 database shared by two shops, partitioned by `shop_id`. A feature that works functionally can still create a serious production cost or latency regression if its queries are inefficient.

Historical normal usage has been approximately **400,000 D1 rows read per day across both shops**. Treat this as a historical baseline for comparison, not as a quota or a target. Unexpected jumps must be investigated.

**Do not introduce expensive database work casually.** Do not merge a feature until its query patterns and expected read impact have been reviewed.

## 2. Required database review for every feature

Before implementing database-dependent functionality:

1. Inspect the existing schema, migrations, indexes, and nearby query implementations. Reuse existing query patterns and indexes where appropriate.
2. List the SQL statements the feature will execute, including reads triggered by page loads, refreshes, polling, mutations, background tasks, and dashboard summaries.
3. Identify query frequency and cardinality. Estimate how often each query runs and how many rows it may examine as the shops and their records grow.
4. Check all joins, correlated subqueries, `EXISTS` / `NOT EXISTS`, aggregations, sorting, filtering, and pagination.
5. Check that tenant/shop filters are present wherever required. Never allow one shop's data to leak into another shop's results.
6. Review whether the query can use existing indexes. Add a new index only when the query pattern and query plan justify it.
7. Run `EXPLAIN QUERY PLAN` for important or potentially expensive queries using representative parameters and realistic query shapes.
8. Record the expected performance impact and how it will be verified after release.

If the query plan or likely data volume cannot be validated, state that limitation clearly and request review rather than claiming the query is optimized.

## 3. SQL and query design rules

- Avoid N+1 query patterns. Prefer a bounded number of queries or a properly indexed batch query.
- Avoid unbounded reads. Use pagination, limits, or narrowly scoped queries for lists and histories.
- Filter by `shop_id` early and use composite indexes that match real filter and sort patterns when justified.
- Ensure join keys and foreign-key lookup columns are indexed where the workload requires it.
- Avoid correlated subqueries over large tables unless the inner lookup is selective and supported by an appropriate index.
- Avoid leading-wildcard searches such as `LIKE '%term%'` on large datasets unless the cost is understood and an appropriate search strategy is used.
- Avoid wrapping indexed columns in functions in predicates or sort expressions when that prevents index use. Consider normalized/search columns or expression indexes only when justified.
- Do not repeatedly calculate expensive dashboard totals on every request if a safely maintained summary/cache is more appropriate. Any summary must have clear invalidation, concurrency, and reconciliation behavior.
- Select only the columns needed. Do not fetch entire rows or tables without a reason.
- Do not add duplicate, overlapping, speculative, or unused indexes.
- Remember that indexes have costs: storage, write amplification, migration time, and maintenance. More indexes do not automatically mean better performance.
- A plan showing `SCAN ... USING INDEX` is not automatically a point lookup or a covering read. Determine whether it scans a large index subset and whether it must visit table rows.
- Do not assume an index is used because it exists. Confirm with the query plan.

## 4. Index and migration discipline

Before adding an index, document:

- The exact query or query family it is intended to improve.
- The relevant `WHERE`, `JOIN`, and `ORDER BY` columns and their order.
- Why existing indexes are insufficient.
- The expected query-plan improvement.
- The write/storage trade-offs and whether a partial or composite index is appropriate.

Migrations must be safe for the existing production database and both shops. Avoid table rebuilds or large backfills without assessing their impact. Make migrations repeatable/idempotent where practical, and provide a rollback or recovery plan.

**Never execute production migrations, deploy a Worker, run bulk updates/deletes, or perform other production mutations without explicit approval from the repository owner.** Read-only inspection and query-plan analysis are allowed when safe.

## 5. Performance verification before merge

For every feature that adds or changes database access, include evidence in the PR:

- The important SQL/query paths introduced or changed.
- Relevant `EXPLAIN QUERY PLAN` output and an explanation of whether it uses selective indexes, scans an index subset, or scans a table.
- Expected query frequency and data volume.
- Indexes added or reused, with reasons.
- Tests covering correctness, tenant isolation, pagination/bounds, and any cache/summary invalidation or concurrency behavior.
- A before/after performance check where measurable. Use D1 Insights after representative normal activity to inspect rows read, executions, and latency.

Do not generate artificial production traffic just to produce Insights data. If there is insufficient activity, say that measurement is pending and verify in a safe test environment where possible.

A PR must explicitly call out any query that is expected to scan a large table or index subset, and explain why that cost is acceptable. Do not hide unresolved performance concerns in the implementation.

## 6. Agent operating rules

- Do not invent schema, indexes, columns, constraints, or data relationships. Inspect the repository and database definitions first.
- Do not add a new table, index, cache, scheduled job, polling loop, or background process merely because it is convenient. Explain the need and operational cost.
- Do not silently expand a feature's scope or introduce unrelated database changes.
- Do not remove existing indexes or change query semantics without checking all call sites and data correctness.
- Do not treat a successful build or passing unit tests as proof of database efficiency.
- If a change could materially increase D1 reads, writes, storage, CPU, or Worker invocations, stop and explain the trade-off before proceeding.
- If the efficient approach is unclear, present the query plan and options for review instead of guessing.
- Keep changes focused and document performance-sensitive decisions in the PR.

## 7. Pull request checklist

Every database-affecting PR must answer:

- [ ] Have the existing schema and indexes been inspected?
- [ ] Have all new/changed SQL statements and their execution frequency been identified?
- [ ] Are queries bounded and scoped to the correct `shop_id`?
- [ ] Have important query plans been checked with `EXPLAIN QUERY PLAN`?
- [ ] Are new indexes justified by specific query plans and workload patterns?
- [ ] Have index write/storage costs and migration safety been considered?
- [ ] Have N+1 queries, unbounded reads, and repeated expensive aggregations been ruled out or documented?
- [ ] Have correctness, tenant isolation, and cache/summary consistency been tested?
- [ ] Is the expected D1 read impact documented?
- [ ] Is production deployment/migration explicitly approved by the owner?

**If a checklist item is not applicable, explain why. Do not check a box without evidence.**
