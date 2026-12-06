BEGIN;

CREATE TABLE teams (
 id UUID NOT NULL DEFAULT gen_random_uuid(), organization_id UUID NOT NULL,
 name TEXT NOT NULL, canonical_name TEXT NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, archived_at TIMESTAMPTZ(3),
 CONSTRAINT teams_pkey PRIMARY KEY (id),
 CONSTRAINT teams_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT teams_name CHECK (btrim(name) <> '' AND canonical_name = lower(btrim(name)) AND canonical_name <> ''),
 CONSTRAINT teams_archive_time CHECK (archived_at >= created_at)
);
CREATE UNIQUE INDEX teams_organization_id_canonical_name_key ON teams(organization_id, canonical_name);
CREATE UNIQUE INDEX teams_organization_id_id_key ON teams(organization_id, id);
CREATE INDEX teams_organization_id_archived_at_id_idx ON teams(organization_id, archived_at, id);

CREATE TABLE projects (
 id UUID NOT NULL DEFAULT gen_random_uuid(), organization_id UUID NOT NULL,
 project_key TEXT NOT NULL, title TEXT NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, archived_at TIMESTAMPTZ(3),
 CONSTRAINT projects_pkey PRIMARY KEY (id),
 CONSTRAINT projects_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT projects_name_key CHECK (btrim(title) <> '' AND project_key ~ '^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$'),
 CONSTRAINT projects_archive_time CHECK (archived_at >= created_at)
);
CREATE UNIQUE INDEX projects_organization_id_project_key_key ON projects(organization_id, project_key);
CREATE UNIQUE INDEX projects_organization_id_id_key ON projects(organization_id, id);
CREATE INDEX projects_organization_id_archived_at_id_idx ON projects(organization_id, archived_at, id);

CREATE TABLE team_memberships (
 organization_id UUID NOT NULL, team_id UUID NOT NULL, member_id UUID NOT NULL,
 joined_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT team_memberships_pkey PRIMARY KEY (organization_id, team_id, member_id),
 CONSTRAINT team_memberships_team_fkey FOREIGN KEY (organization_id, team_id) REFERENCES teams(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT team_memberships_member_fkey FOREIGN KEY (organization_id, member_id) REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX team_memberships_organization_id_member_id_idx ON team_memberships(organization_id, member_id);

CREATE TABLE project_memberships (
 organization_id UUID NOT NULL, project_id UUID NOT NULL, member_id UUID NOT NULL,
 granted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ended_at TIMESTAMPTZ(3),
 CONSTRAINT project_memberships_pkey PRIMARY KEY (organization_id, project_id, member_id),
 CONSTRAINT project_memberships_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT project_memberships_member_fkey FOREIGN KEY (organization_id, member_id) REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT project_memberships_end_time CHECK (ended_at >= granted_at)
);
CREATE INDEX project_memberships_organization_id_member_id_ended_at_project_id_idx ON project_memberships(organization_id, member_id, ended_at, project_id);

COMMIT;
