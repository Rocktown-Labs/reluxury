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
--> statement-breakpoint
CREATE TRIGGER prevent_negative_inventory BEFORE INSERT ON products
WHEN NEW.quantity < 0 BEGIN SELECT RAISE(ABORT,'Insufficient stock'); END;
--> statement-breakpoint
CREATE TRIGGER check_seat_change BEFORE UPDATE OF status,seats,event_id ON event_registrations
WHEN NEW.status <> 'cancelled' AND EXISTS (
 SELECT 1 FROM events e WHERE e.id=NEW.event_id AND e.capacity <
 NEW.seats + (SELECT COALESCE(sum(seats),0) FROM event_registrations
 WHERE event_id=e.id AND status<>'cancelled' AND id<>OLD.id))
BEGIN SELECT RAISE(ABORT,'Workshop unavailable'); END;
--> statement-breakpoint
CREATE TRIGGER sync_workshop_insert AFTER INSERT ON event_registrations
BEGIN
 UPDATE products SET quantity = max(0,
   COALESCE((SELECT capacity FROM events WHERE id=products.id),999)
   - (SELECT COALESCE(sum(seats),0) FROM event_registrations WHERE event_id=products.id AND status<>'cancelled'))
 WHERE id IN (NEW.event_id) AND category_id='cat-workshops';
END;
--> statement-breakpoint
CREATE TRIGGER sync_workshop_update AFTER UPDATE OF seats,status,event_id ON event_registrations
BEGIN
 UPDATE products SET quantity = max(0,
   COALESCE((SELECT capacity FROM events WHERE id=products.id),999)
   - (SELECT COALESCE(sum(seats),0) FROM event_registrations WHERE event_id=products.id AND status<>'cancelled'))
 WHERE id IN (NEW.event_id,OLD.event_id) AND category_id='cat-workshops';
END;
--> statement-breakpoint
CREATE TRIGGER sync_workshop_delete AFTER DELETE ON event_registrations
BEGIN
 UPDATE products SET quantity = max(0,
   COALESCE((SELECT capacity FROM events WHERE id=products.id),999)
   - (SELECT COALESCE(sum(seats),0) FROM event_registrations WHERE event_id=products.id AND status<>'cancelled'))
 WHERE id IN (OLD.event_id) AND category_id='cat-workshops';
END;
