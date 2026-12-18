package violations

// expect: STY-002 (formatters report at the start of the hunk)
import (
	"example.com/styletemplate/internal/config"
	"fmt"
)

// Imports mixes local and standard-library imports in one group.
func Imports() string { return fmt.Sprint(config.Config{}) }
