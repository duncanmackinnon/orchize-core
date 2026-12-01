package Orchize::Retry;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(retry_delay);

sub retry_delay {
    my ($attempt, $base_ms) = @_;
    return $base_ms * (2 ** ($attempt + 1));
}

1;
