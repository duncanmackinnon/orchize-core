package Orchize::Unique;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(unique);

sub unique {
    my (@values) = @_;
    my %seen = map { $_ => 1 } @values;
    return sort keys %seen;
}

1;
