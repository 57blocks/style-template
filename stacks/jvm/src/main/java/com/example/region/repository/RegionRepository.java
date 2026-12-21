package com.example.region.repository;

import java.sql.Types;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.function.Supplier;
import javax.sql.DataSource;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionTemplate;

/** Reads and writes the regions tree. */
@Repository
public class RegionRepository {
    /** The advisory lock every write to the regions tree takes first. */
    public static final long REGION_TREE_LOCK = 4815162343L;

    /**
     * Every region in scope for :regions: each of them and, through the regions table, everything
     * below them. Never upwards: a sub-region doesn't see its parent's rows. Unknown codes give an
     * empty scope; callers must not pass an empty list (SQL has no empty IN list).
     */
    public static final String REGION_SCOPE_SQL = "WITH RECURSIVE scope(code) AS ("
            + " SELECT code FROM regions WHERE code IN (:regions)"
            + " UNION SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code)";

    /** An order still references the region (orders_region_fkey). */
    public static final class RegionInUseException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private final JdbcClient jdbc;
    private final TransactionTemplate tx;

    /** Statements run through jdbc join tx's transaction, since both use this data source. */
    public RegionRepository(DataSource dataSource) {
        this.jdbc = JdbcClient.create(dataSource);
        this.tx = new TransactionTemplate(new DataSourceTransactionManager(dataSource));
    }

    /**
     * Runs fn in one transaction holding REGION_TREE_LOCK: the checks fn makes (in scope?
     * a cycle? in use?) and the write it then does see a tree nobody else is changing. Two admins
     * moving a and b under each other at once would otherwise both pass the cycle check. Tree
     * writes are rare, so one lock for the whole tree costs nothing that matters.
     */
    public <T> T inTreeLock(Supplier<T> fn) {
        return tx.execute(status -> {
            jdbc.sql("SELECT pg_advisory_xact_lock(:id)")
                    .param("id", REGION_TREE_LOCK)
                    .query()
                    .listOfRows();
            return fn.get();
        });
    }

    /** codes and every region below them; unknown codes and an empty list give an empty set. */
    public Set<String> subtree(List<String> codes) {
        if (codes.isEmpty()) {
            return Set.of();
        }
        return new HashSet<>(jdbc.sql(REGION_SCOPE_SQL + " SELECT code FROM scope")
                .param("regions", codes)
                .query(String.class)
                .list());
    }

    /** A row of the regions table; parent is null for a top-level region. */
    public record Region(String code, String parent) {}

    /**
     * A page of a subtree: limit rows in sort order (code, -code, parent, -parent) after the row
     * (afterParent, after), or from the start when after is ""; only parent's direct sub-regions
     * unless it is ""; only depth levels below a covered region unless depth is null; only codes
     * containing search unless it is "".
     */
    public record Filter(
            String parent, String after, int limit, Integer depth, String sort, String afterParent, String search) {}

    /**
     * Walks the subtree from the covered regions counting levels and stops :depth levels down; a
     * region reached from two covered regions is listed once; a null :depth walks the whole subtree.
     * :sort picks one of four fixed orders and the keyset condition that matches it: the statement is
     * the same text for every request, so no part of the request becomes SQL. parent is '' for a
     * top-level region, so it sorts and compares like any other value. The search uses strpos, a
     * plain substring test: unlike LIKE, a % or _ in the keyword is just a character, never a wildcard.
     */
    private static final String LIST_SUBTREE_SQL =
            "WITH RECURSIVE scope(code, parent, depth) AS (SELECT code, parent, 0 FROM regions WHERE code IN (:codes)"
                    + " UNION ALL SELECT r.code, r.parent, s.depth + 1 FROM regions r JOIN scope s ON r.parent = s.code"
                    + " WHERE CAST(:depth AS int) IS NULL OR s.depth < CAST(:depth AS int))"
                    + " SELECT code, parent FROM (SELECT DISTINCT code, coalesce(parent, '') AS parent FROM scope"
                    + " WHERE (CAST(:parent AS text) = '' OR parent = CAST(:parent AS text))"
                    + " AND (CAST(:search AS text) = '' OR strpos(code, lower(CAST(:search AS text))) > 0)) d"
                    + " WHERE CAST(:after AS text) = ''"
                    + " OR (CAST(:sort AS text) = 'code' AND code > :after) OR (CAST(:sort AS text) = '-code' AND code < :after)"
                    + " OR (CAST(:sort AS text) = 'parent' AND (parent, code) > (CAST(:afterParent AS text), :after))"
                    + " OR (CAST(:sort AS text) = '-parent' AND (parent, code) < (CAST(:afterParent AS text), :after))"
                    + " ORDER BY CASE WHEN CAST(:sort AS text) = 'code' THEN code END,"
                    + " CASE WHEN CAST(:sort AS text) = '-code' THEN code END DESC,"
                    + " CASE WHEN CAST(:sort AS text) = 'parent' THEN parent END, CASE WHEN CAST(:sort AS text) = 'parent' THEN code END,"
                    + " CASE WHEN CAST(:sort AS text) = '-parent' THEN parent END DESC,"
                    + " CASE WHEN CAST(:sort AS text) = '-parent' THEN code END DESC"
                    + " LIMIT :limit";

    /**
     * A page of the subtree of covered in one statement, whatever the page size: keyset paging in
     * the requested order, only regions in the caller's subtree. The parent and depth filters apply
     * inside that subtree, so they narrow the scope and can never widen it. The subtree is walked
     * on every page; a regions tree is small enough for that.
     */
    public List<Region> listSubtree(List<String> covered, Filter filter) {
        return jdbc.sql(LIST_SUBTREE_SQL)
                .param("codes", covered)
                .param("after", filter.after())
                .param("parent", filter.parent())
                .param("limit", filter.limit())
                .param("depth", filter.depth(), Types.INTEGER)
                .param("sort", filter.sort())
                .param("afterParent", filter.afterParent())
                .param("search", filter.search())
                .query((rs, rowNum) -> {
                    String parent = rs.getString("parent");
                    return new Region(rs.getString("code"), parent.isEmpty() ? null : parent);
                })
                .list();
    }

    /** code's parent (null for a top-level region), or empty if code doesn't exist. */
    public Optional<Optional<String>> lookup(String code) {
        return jdbc.sql("SELECT parent FROM regions WHERE code = :code")
                .param("code", code)
                .query((rs, rowNum) -> Optional.ofNullable(rs.getString("parent")))
                .optional();
    }

    public void insertRoot(String code) {
        jdbc.sql("INSERT INTO regions (code, parent) VALUES (:code, NULL)")
                .param("code", code)
                .update();
    }

    public boolean exists(String code) {
        return jdbc.sql("SELECT count(*) FROM regions WHERE code = :code")
                        .param("code", code)
                        .query(Integer.class)
                        .single()
                > 0;
    }

    /** Creates code under parent, or moves it there; true if it was created. */
    public boolean upsert(String code, String parent) {
        return jdbc.sql("INSERT INTO regions (code, parent) VALUES (:code, :parent)"
                        + " ON CONFLICT (code) DO UPDATE SET parent = EXCLUDED.parent RETURNING (xmax = 0)")
                .param("code", code)
                .param("parent", parent)
                .query(Boolean.class)
                .single();
    }

    /**
     * An order filed into code since inUse looked (orders are written without the tree lock) makes
     * the foreign key refuse: RegionInUseException.
     */
    public void delete(String code) {
        try {
            jdbc.sql("DELETE FROM regions WHERE code = :code")
                    .param("code", code)
                    .update();
        } catch (DataIntegrityViolationException e) {
            throw new RegionInUseException();
        }
    }

    /** Whether code has sub-regions or orders. */
    public boolean inUse(String code) {
        return jdbc.sql("SELECT EXISTS (SELECT 1 FROM regions WHERE parent = :code)"
                        + " OR EXISTS (SELECT 1 FROM orders WHERE region = :code)")
                .param("code", code)
                .query(Boolean.class)
                .single();
    }
}
