# How Ralph routes model calls

Ralph builds project routes from the signed catalog, enabled connections, and the model selections for each connection. A task can have separate routes for planning, implementation, and review. Catalog entries marked unrated provide no measured quality ranking.

- **Automatic routes** group candidates by quality when ratings exist. The project profile can prioritize latency or cost within a quality band. During execution, adaptive worker routing can also use comparable local verification results.
- **Fixed routes** try candidates in the specified order. **Model pins** use the exact connection, model, and reasoning effort. An unavailable pin requires operator attention.
- **Independent review** prefers a provider other than the one that did the work, subject to the approved routes and the workload’s review policy.

Ralph saves the approved routes with the run and records the connection, model, attempts, and available usage. Update your project routes with `ralph config refresh` after a catalog update. [Providers and catalog](../providers/index.md) · [Verification](../reliability/verification.md)
