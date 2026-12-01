package Orchize::Currency;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(parse_currency);

sub parse_currency {
    my ($value) = @_;
    $value //= '';
    $value =~ s/[^0-9-]//g;
    return 0 + $value;
}

1;
