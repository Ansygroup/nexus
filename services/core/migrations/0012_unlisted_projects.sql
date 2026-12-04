-- ADR-036: a project can be registered unlisted. `repo_visibility` is how the project is listed, not how the
-- repository is hosted: a public repository whose manifest is not permissively licensed can be registered,
-- analysed and evidenced, while its capabilities stay visible to its own org and never enter the public
-- catalogue. 0005 restricted the column to 'public'; that restriction is what this relaxes, and nothing else.
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_repo_visibility_check;
ALTER TABLE projects ADD CONSTRAINT projects_repo_visibility_check CHECK (repo_visibility IN ('public', 'private'));
