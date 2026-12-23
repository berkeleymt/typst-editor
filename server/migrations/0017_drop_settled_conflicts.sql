-- Our side of a settled conflict is kept as a commit. SQL can't make those, so
-- the server does right before this runs (`db::convert`).
DROP TABLE settled_conflicts;
