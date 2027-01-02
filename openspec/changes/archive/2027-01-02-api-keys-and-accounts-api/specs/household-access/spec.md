## ADDED Requirements

### Requirement: API keys end with the administrator role

Archant SHALL revoke a person's API keys when they stop being an administrator or are removed from the household. A later promotion SHALL NOT restore them.

#### Scenario: Demote an administrator who holds a key

- **WHEN** an administrator becomes a member, and is later promoted again
- **THEN** requests with their former key are refused throughout.
