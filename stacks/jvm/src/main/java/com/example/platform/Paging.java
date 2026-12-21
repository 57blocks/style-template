package com.example.platform;

/**
 * Page bounds every list operation shares: the spec gives each list's limit this default and
 * maximum. The parsers turn a malformed number into the same refusal as an out-of-range one.
 */
public final class Paging {
    public static final int DEFAULT_PAGE_SIZE = 20;

    public static final int MAX_PAGE_SIZE = 100;

    private Paging() {}

    /** A list query the service refuses: a bad limit, cursor or filter, or filters that can't be combined. */
    public static final class InvalidListQueryException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public InvalidListQueryException() {
            super("invalid list query");
        }
    }

    /** The page size a request asked for: the default when limit is absent. */
    public static int pageSize(String limit) {
        return limit == null ? DEFAULT_PAGE_SIZE : parseInt(limit);
    }

    /** An integer query parameter, or InvalidListQueryException. */
    public static int parseInt(String value) {
        try {
            return Integer.parseInt(value);
        } catch (NumberFormatException e) {
            throw new InvalidListQueryException();
        }
    }

    /** A long query parameter, or InvalidListQueryException. */
    public static long parseLong(String value) {
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException e) {
            throw new InvalidListQueryException();
        }
    }
}
