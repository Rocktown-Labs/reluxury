ALTER TABLE event_registrations ADD COLUMN seats INTEGER NOT NULL DEFAULT 1 CHECK (seats > 0 AND typeof(seats)='integer');
--> statement-breakpoint
CREATE TRIGGER prevent_oversell BEFORE UPDATE OF quantity ON products
WHEN NEW.quantity < 0 BEGIN SELECT RAISE(ABORT,'Insufficient stock'); END;
--> statement-breakpoint
CREATE TRIGGER reserve_seats BEFORE INSERT ON event_registrations
WHEN NEW.status <> 'cancelled' BEGIN
 SELECT RAISE(ABORT,'Workshop unavailable') WHERE NOT EXISTS (
 SELECT 1 FROM events e WHERE e.id=NEW.event_id AND e.is_active=1 AND e.start_date>unixepoch()*1000
 AND (e.capacity IS NULL OR e.capacity >= NEW.seats + (SELECT COALESCE(sum(seats),0) FROM event_registrations WHERE event_id=e.id AND status<>'cancelled')));
END;
--> statement-breakpoint
CREATE TRIGGER protect_capacity BEFORE UPDATE OF capacity ON events
WHEN NEW.capacity < (SELECT COALESCE(sum(seats),0) FROM event_registrations WHERE event_id=NEW.id AND status<>'cancelled')
BEGIN SELECT RAISE(ABORT,'Capacity below booked seats'); END;
