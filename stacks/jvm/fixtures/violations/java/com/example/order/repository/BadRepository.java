package com.example.order.repository;

import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;

// Breaks backend rules on purpose. `// expect: XXX` applies to the next line.
public class BadRepository {
    private final JdbcTemplate jdbc;

    public BadRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<Long> byStatus(String status) {
        // expect: BE-002
        return jdbc.queryForList("SELECT id FROM orders WHERE status = '" + status + "'", Long.class);
    }
}
