package com.example.region.service;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.InvalidPageException;
import com.example.region.repository.RegionRepository;
import com.example.region.repository.RegionRepository.Region;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;

/**
 * Region management for region admins. A region admin covering regions R may write only strictly
 * below R: the target and any new parent must lie in the subtree of R, and the regions in R are
 * read-only to them (BE-022). Writes keep the tree a tree: no region may become its own ancestor,
 * and a region with sub-regions or orders can't be deleted (BE-021). Each write checks and changes
 * the tree inside one tree lock, so concurrent writes can't combine into a broken tree (BE-024).
 */
@Service
public class RegionService {
    /** A cursor is sort|parent|code. */
    private static final int CURSOR_PARTS = 3;

    private static final Pattern REGION_CODE = Pattern.compile("^[a-z][a-z0-9-]{1,30}$");

    /** Outside the caller's scope, or doesn't exist: one error, so scope can't be probed. */
    public static final class RegionNotFoundException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** The write would break the tree (BE-021). */
    public static final class RegionConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** A malformed code or a missing parent. */
    public static final class InvalidRegionException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private final RegionRepository regions;

    public RegionService(RegionRepository regions) {
        this.regions = regions;
    }

    /** One page of regions; nextAfter (a code) is null on the last page. */
    public record RegionPage(List<Region> items, String nextAfter) {}

    /**
     * A page of the caller's subtree ordered by code (BE-016, BE-020): the covered regions and
     * everything below them; nothing for a caller covering no region. after is null or the previous
     * page's last code.
     */
    public RegionPage list(List<String> covered, int limit, String after) {
        return list(covered, new ListQuery(limit, after, null, null, null, null));
    }

    /** The deepest depth filter listRegions accepts (contracts/api/openapi.yaml). */
    public static final int MAX_REGION_DEPTH = 10;

    /**
     * One page request: limit, the previous page's last code (or null), and optional filters: parent
     * (its direct sub-regions) or depth (levels below a covered region), not both.
     */
    public record ListQuery(int limit, String after, String parent, Integer depth, String sort, String search) {}

    /**
     * With q.parent(), only its direct sub-regions within the caller's subtree; with q.depth(), only
     * the regions at most that many levels below a covered one (BE-020).
     */
    public RegionPage list(List<String> covered, ListQuery q) {
        RegionRepository.Filter f = toFilter(q);
        if (f == null) {
            throw new InvalidPageException();
        }
        if (covered.isEmpty()) {
            return new RegionPage(List.of(), null);
        }
        List<Region> items = regions.listSubtree(covered, f);
        if (items.size() < q.limit()) {
            return new RegionPage(items, null);
        }
        Region last = items.getLast();
        return new RegionPage(
                items, encodeCursor(f.sort(), Objects.requireNonNullElse(last.parent(), ""), last.code()));
    }

    /** The orders listRegions offers (contracts/api/openapi.yaml). */
    private static final List<String> REGION_SORTS = List.of("code", "-code", "parent", "-parent");

    /**
     * Checks q and turns it into the repository's filter, or null: a limit within 1..MAX_PAGE_SIZE;
     * a parent that is null or a region code; a depth that is null or within 0..MAX_REGION_DEPTH, and
     * not with a parent; a known sort (default code); and a cursor that is null or one this sort issued.
     */
    private static RegionRepository.Filter toFilter(ListQuery q) {
        String sort = Objects.requireNonNullElse(q.sort(), "code");
        boolean ok = q.limit() >= 1 && q.limit() <= OrderService.MAX_PAGE_SIZE && hasValidFilters(q);
        String[] cursor = q.after() == null ? new String[] {"", ""} : decodeCursor(q.after(), sort);
        if (!ok || !REGION_SORTS.contains(sort) || cursor == null) {
            return null;
        }
        return new RegionRepository.Filter(
                Objects.requireNonNullElse(q.parent(), ""),
                cursor[1],
                q.limit(),
                Objects.requireNonNullElse(q.depth(), -1),
                sort,
                cursor[0],
                Objects.requireNonNullElse(q.search(), ""));
    }

    /** The longest keyword listRegions accepts (contracts/api/openapi.yaml). */
    public static final int MAX_SEARCH_LENGTH = 30;

    /** parent null or a code; depth valid; a search of at most MAX_SEARCH_LENGTH characters. */
    private static boolean hasValidFilters(ListQuery q) {
        boolean searchOk =
                q.search() == null || q.search().codePointCount(0, q.search().length()) <= MAX_SEARCH_LENGTH;
        return searchOk && isCodeOrNull(q.parent()) && isValidDepth(q);
    }

    private static boolean isValidDepth(ListQuery q) {
        return q.depth() == null || (q.depth() >= 0 && q.depth() <= MAX_REGION_DEPTH && q.parent() == null);
    }

    /** The opaque cursor after the row (parent, code) in sort. */
    private static String encodeCursor(String sort, String parent, String code) {
        return java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString((sort + "|" + parent + "|" + code).getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

    /**
     * {parent, code} of a cursor, or null unless it is well formed and was issued for sort, so a
     * cursor from another order can't skip or repeat rows.
     */
    private static String[] decodeCursor(String cursor, String sort) {
        String raw;
        try {
            raw = new String(java.util.Base64.getUrlDecoder().decode(cursor), java.nio.charset.StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return null;
        }
        String[] parts = raw.split("\\|", -1);
        if (parts.length != CURSOR_PARTS
                || !parts[0].equals(sort)
                || !REGION_CODE.matcher(parts[2]).matches()) {
            return null;
        }
        return parts[1].isEmpty() || REGION_CODE.matcher(parts[1]).matches() ? new String[] {parts[1], parts[2]} : null;
    }

    private static boolean isCodeOrNull(String v) {
        return v == null || REGION_CODE.matcher(v).matches();
    }

    /** The part of the caller's subtree they may change: everything below the covered regions. */
    private Set<String> writable(Set<String> scope, List<String> covered) {
        Set<String> out = new HashSet<>(scope);
        covered.forEach(out::remove);
        return out;
    }

    /**
     * Creates code as a top-level region, for a region-root-admin; true if created (BE-021, BE-023,
     * BE-024). A repeat is a no-op; a code that exists under a parent is a conflict, never moved to
     * the top (moves are put's).
     */
    public boolean putRoot(String code) {
        if (code == null || !REGION_CODE.matcher(code).matches()) {
            throw new InvalidRegionException();
        }
        return regions.inTreeLock(() -> {
            var found = regions.lookup(code);
            if (found.isPresent() && found.get().isPresent()) {
                throw new RegionConflictException();
            }
            if (found.isPresent()) {
                return false;
            }
            regions.insertRoot(code);
            return true;
        });
    }

    /** Creates code under parent or moves it there; true if created (BE-021..024). */
    public boolean put(List<String> covered, String code, String parent) {
        validate(code, parent);
        return regions.inTreeLock(() -> {
            Set<String> scope = regions.subtree(covered);
            // The parent may be a covered region itself (creating a child of it).
            if (!scope.contains(parent)) {
                throw new RegionNotFoundException();
            }
            if (regions.exists(code)) {
                checkMove(writable(scope, covered), code, parent);
            }
            return regions.upsert(code, parent);
        });
    }

    private static void validate(String code, String parent) {
        if (code == null || !REGION_CODE.matcher(code).matches() || parent == null || parent.isEmpty()) {
            throw new InvalidRegionException();
        }
    }

    /** An existing region moves only within the writable scope, and never under itself. */
    private void checkMove(Set<String> writable, String code, String parent) {
        if (!writable.contains(code)) {
            throw new RegionNotFoundException();
        }
        if (regions.subtree(List.of(code)).contains(parent)) {
            throw new RegionConflictException();
        }
    }

    /** Deletes an empty region strictly below the caller's regions (BE-021, BE-022, BE-024). */
    public void delete(List<String> covered, String code) {
        regions.inTreeLock(() -> {
            if (!writable(regions.subtree(covered), covered).contains(code)) {
                throw new RegionNotFoundException();
            }
            deleteEmpty(code);
            return null;
        });
    }

    /**
     * Deletes an empty top-level region, for a region-root-admin (BE-021, BE-023, BE-024). A code
     * that isn't a top-level region is not found here: sub-regions are delete's, inside a region
     * admin's scope.
     */
    public void deleteRoot(String code) {
        regions.inTreeLock(() -> {
            var found = regions.lookup(code);
            if (found.isEmpty() || found.get().isPresent()) {
                throw new RegionNotFoundException();
            }
            deleteEmpty(code);
            return null;
        });
    }

    /**
     * Deletes code unless it has sub-regions or orders; a row filed into it since the check is
     * refused by a foreign key, also a conflict. Runs inside the caller's tree lock.
     */
    private void deleteEmpty(String code) {
        if (regions.inUse(code)) {
            throw new RegionConflictException();
        }
        try {
            regions.delete(code);
        } catch (RegionRepository.RegionInUseException e) {
            throw new RegionConflictException();
        }
    }
}
