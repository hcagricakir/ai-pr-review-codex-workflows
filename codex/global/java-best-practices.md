# Java Best Practices

- Prefer constructor injection over field injection.
- Keep controller, service, repository, DTO, and entity responsibilities separate.
- Validate incoming API requests before business logic runs.
- Keep transactions at service boundaries when mutations need consistency.
- Avoid accidental `NullPointerException` by validating nullable inputs and using clear contracts.
- Avoid N+1 query patterns and unbounded data loading.
- Keep public methods small, named by intent, and covered by focused tests.
- Do not expose persistence entities directly from controllers when DTOs are practical.
