package com.example.region.service;

import com.example.platform.Paging;
import com.example.platform.Paging.InvalidListQueryException;
import com.example.region.repository.RegionRepository;
import com.example.region.repository.RegionRepository.Region;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;

/**
 * Region management for region admins. A region admin covering regions R may write only strictly
 * below R: the target and any new parent must lie in the subtree of R, and the regions in R are
 * read-only to them. Writes keep the tree a tree: no region may become its own ancestor, and a
 * region with sub-regions or orders can't be deleted. Each write checks and changes the tree inside
 * one tree lock, so concurrent writes can't combine into a broken tree.
 */
@Service
public class RegionService {
    /** A cursor is sort|parent|code. */
    private static final int CURSOR_PARTS = 3;

    private static final Pattern REGION_CODE = Pattern.compile("^[a-z][a-z0-9-]{1,30}$");

    /** The orders listRegions offers (contracts/api/openapi.yaml). */
    private static final List<String> REGION_SORTS = List.of("code", "-code", "parent", "-parent");

    /** The deepest depth filter listRegions accepts (contracts/api/openapi.yaml). */
    public static final int MAX_REGION_DEPTH = 10;

    /** The longest keyword listRegions accepts (contracts/api/openapi.yaml). */
    public static final int MAX_SEARCH_LENGTH = 30;

    /** Outside the caller's scope, or doesn't exist: one error, so scope can't be probed. */
    public static final class RegionNotFoundException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** The write would break the tree. */
    public static final class RegionConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** A malformed code or a missing parent. */
    public static final class InvalidRegionException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** A region as the API returns it; parent is null for a top-level region. */
    public record RegionDto(String code, String parent) {}

    /** One page of regions; nextAfter is the opaque cursor of the next page, null on the last. */
    public record RegionPage(List<RegionDto> items, String nextAfter) {}

    /**
     * One page request. limit is the page size; after is null or the previous page's nextAfter,
     * issued for the same sort; parent (only its direct sub-regions) and depth (only regions at most
     * that many levels below a covered one) are null or set, never both; sort is null (code order) or
     * one of code, -code, parent, -parent; search is null or a keyword the codes must contain.
     */
    public record ListQuery(int limit, String after, String parent, Integer depth, String sort, String search) {}

    private final RegionRepository regions;

    public RegionService(RegionRepository regions) {
        this.regions = regions;
    }

    /**
     * A page of the caller's subtree in code order: the covered regions and everything below them;
     * nothing for a caller covering no region. after is null or the previous page's nextAfter.
     */
    public RegionPage list(List<String> covered, int limit, String after) {
        return list(covered, new ListQuery(limit, after, null, null, null, null));
    }

    /** A page of the caller's subtree, narrowed by the query's filters and in its order. */
    public RegionPage list(List<String> covered, ListQuery query) {
        RegionRepository.Filter filter = toFilter(query);
        if (covered.isEmpty()) {
            return new RegionPage(List.of(), null);
        }
        List<Region> rows = regions.listSubtree(covered, filter);
        List<RegionDto> items = rows.stream()
                .map(row -> new RegionDto(row.code(), row.parent()))
                .toList();
        if (rows.size() < query.limit()) {
            return new RegionPage(items, null);
        }
        Region last = rows.getLast();
        return new RegionPage(
                items, encodeCursor(filter.sort(), Objects.requireNonNullElse(last.parent(), ""), last.code()));
    }

    /**
     * Checks query and turns it into the repository's filter, or throws InvalidListQueryException: a
     * limit within 1..MAX_PAGE_SIZE; valid filters; a known sort (default code); and a cursor that is
     * null or one this sort issued.
     */
    private static RegionRepository.Filter toFilter(ListQuery query) {
        String sort = Objects.requireNonNullElse(query.sort(), "code");
        boolean valid = query.limit() >= 1
                && query.limit() <= Paging.MAX_PAGE_SIZE
                && hasValidFilters(query)
                && REGION_SORTS.contains(sort);
        String[] cursor = query.after() == null ? new String[] {"", ""} : decodeCursor(query.after(), sort);
        if (!valid || cursor == null) {
            throw new InvalidListQueryException();
        }
        return new RegionRepository.Filter(
                Objects.requireNonNullElse(query.parent(), ""),
                cursor[1],
                query.limit(),
                query.depth(),
                sort,
                cursor[0],
                Objects.requireNonNullElse(query.search(), ""));
    }

    /** parent null or a code; depth valid; a search of 1 to MAX_SEARCH_LENGTH characters if given. */
    private static boolean hasValidFilters(ListQuery query) {
        String search = query.search();
        boolean searchValid =
                search == null || (!search.isEmpty() && search.codePointCount(0, search.length()) <= MAX_SEARCH_LENGTH);
        return searchValid && isCodeOrNull(query.parent()) && isValidDepth(query);
    }

    private static boolean isValidDepth(ListQuery query) {
        Integer depth = query.depth();
        return depth == null || (depth >= 0 && depth <= MAX_REGION_DEPTH && query.parent() == null);
    }

    /** The opaque cursor after the row (parent, code) in sort. */
    private static String encodeCursor(String sort, String parent, String code) {
        return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString((sort + "|" + parent + "|" + code).getBytes(StandardCharsets.UTF_8));
    }

    /**
     * {parent, code} of a cursor, or null unless it is well formed and was issued for sort, so a
     * cursor from another order can't skip or repeat rows.
     */
    private static String[] decodeCursor(String cursor, String sort) {
        String raw;
        try {
            raw = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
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

    private static boolean isCodeOrNull(String value) {
        return value == null || REGION_CODE.matcher(value).matches();
    }

    /** The part of the caller's subtree they may change: everything below the covered regions. */
    private Set<String> writable(Set<String> scope, List<String> covered) {
        Set<String> out = new HashSet<>(scope);
        covered.forEach(out::remove);
        return out;
    }

    /**
     * Creates code as a top-level region, for a region-root-admin; true if created. A repeat is a
     * no-op; a code that exists under a parent is a conflict, never moved to the top (moves are
     * put's).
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

    /** Creates code under parent or moves it there; true if created. */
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

    /** Deletes an empty region strictly below the caller's regions. */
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
     * Deletes an empty top-level region, for a region-root-admin. A code that isn't a top-level
     * region is not found here: sub-regions are delete's, inside a region admin's scope.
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
